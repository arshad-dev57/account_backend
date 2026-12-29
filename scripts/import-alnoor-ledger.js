/**
 * Import legacy customer/supplier balances, ledger entries, and item lines
 * into company "Al-Noor Stationery" (read-only historical ledger tables).
 *
 * Usage:
 *   node scripts/import-alnoor-ledger.js --dry-run
 *   node scripts/import-alnoor-ledger.js --apply
 *
 * Optional flags:
 *   --zip=/path/to/alnoor_ledger_import.zip
 *   --items=/path/to/items.csv
 *   --units=/path/to/units.csv
 *   --company-id=<uuid>
 */

const fs = require('fs');
const { execSync } = require('child_process');
const { randomUUID } = require('crypto');
const prisma = require('../prisma/client');

const DEFAULT_COMPANY_ID = '9e48116d-55e6-4fd5-ae9a-7fb73c124fff';
const DEFAULT_ZIP =
  '/Users/glplanet/.gemini/antigravity/brain/4dc5f516-c3e4-46df-a87c-5c6af2716f27/.user_uploaded/media_1798449046117_97fc06f4.zip';
const DEFAULT_ITEMS =
  '/Users/glplanet/.gemini/antigravity/brain/4dc5f516-c3e4-46df-a87c-5c6af2716f27/.user_uploaded/media_1798449084942_72498533.csv';

function parseArgs(argv) {
  const args = {
    apply: false,
    dryRun: true,
    zip: DEFAULT_ZIP,
    items: DEFAULT_ITEMS,
    units: null,
    companyId: DEFAULT_COMPANY_ID,
  };
  for (const a of argv.slice(2)) {
    if (a === '--apply') {
      args.apply = true;
      args.dryRun = false;
    } else if (a === '--dry-run') {
      args.dryRun = true;
      args.apply = false;
    } else if (a.startsWith('--zip=')) args.zip = a.slice(6);
    else if (a.startsWith('--items=')) args.items = a.slice(8);
    else if (a.startsWith('--units=')) args.units = a.slice(8);
    else if (a.startsWith('--company-id=')) args.companyId = a.slice(13);
  }
  return args;
}

function parseCSV(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQ = false;
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inQ) {
      if (c === '"' && clean[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') {
        inQ = false;
      } else {
        cur += c;
      }
    } else if (c === '"') {
      inQ = true;
    } else if (c === ',') {
      row.push(cur);
      cur = '';
    } else if (c === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else if (c === '\n') {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += c;
    }
  }
  if (cur.length > 0 || row.length > 0) {
    row.push(cur);
    rows.push(row);
  }
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.trim());
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    if (cols.length === 1 && cols[0] === '') continue;
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = cols[c] ?? '';
    }
    out.push(obj);
  }
  return out;
}

function toCents(val) {
  const n = Number(String(val ?? '').trim());
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function centsToDecimalStr(cents) {
  return (cents / 100).toFixed(2);
}

function normPhone(p) {
  if (!p) return '';
  let d = String(p).replace(/\D/g, '');
  if (d.startsWith('92') && d.length >= 12) d = '0' + d.slice(2);
  return d;
}

function normName(n) {
  return String(n ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

function parseEntryDate(dateStr) {
  const s = String(dateStr ?? '').trim();
  if (!s) throw new Error(`Invalid empty date`);
  // Keep original calendar date in UTC noon or midnight UTC
  return new Date(`${s}T00:00:00.000Z`);
}

async function main() {
  const args = parseArgs(process.argv);
  console.log(`Mode: ${args.apply ? 'APPLY (transactional)' : 'DRY RUN (read-only)'}`);
  console.log(`Company ID: ${args.companyId}`);

  const company = await prisma.company.findUnique({
    where: { id: args.companyId },
    select: { id: true, name: true, slug: true },
  });
  if (!company) {
    throw new Error(`Company ${args.companyId} not found`);
  }
  console.log(`Target Company: ${company.name} (${company.slug})`);

  // 1. Parse CSVs
  const pbRaw = execSync(`unzip -p "${args.zip}" parties_balances.csv`, {
    maxBuffer: 50 * 1024 * 1024,
  }).toString('utf8');
  const leRaw = execSync(`unzip -p "${args.zip}" ledger_entries.csv`, {
    maxBuffer: 100 * 1024 * 1024,
  }).toString('utf8');
  const liRaw = execSync(`unzip -p "${args.zip}" ledger_items.csv`, {
    maxBuffer: 100 * 1024 * 1024,
  }).toString('utf8');
  const itemsRaw = fs.readFileSync(args.items, 'utf8');

  const pbRows = parseCSV(pbRaw);
  const leRows = parseCSV(leRaw);
  const liRows = parseCSV(liRaw);
  const itemRows = parseCSV(itemsRaw);

  const unitMap = new Map();
  if (args.units && fs.existsSync(args.units)) {
    const unitRows = parseCSV(fs.readFileSync(args.units, 'utf8'));
    for (const u of unitRows) {
      const uid = parseInt(u.unit_id || u.id || u.legacy_unit_id, 10);
      const uname = String(u.unit_name || u.name || '').trim();
      if (Number.isFinite(uid) && uname) unitMap.set(uid, uname);
    }
    console.log(`Loaded ${unitMap.size} units from ${args.units}`);
  } else {
    console.log('No units export provided — keeping legacy_unit_id with unitName = null.');
  }

  const itemNameById = new Map();
  for (const it of itemRows) {
    const iid = parseInt(it.item_id, 10);
    if (Number.isFinite(iid)) itemNameById.set(iid, String(it.item_name ?? '').trim());
  }

  // 2. Filter out legacy_name_type = 2 (112 RENTS, 113 SALARIES)
  const skippedType2 = pbRows.filter((r) => String(r.legacy_name_type).trim() === '2');
  const activePbRows = pbRows.filter((r) => String(r.legacy_name_type).trim() !== '2');

  const skippedIds = new Set(skippedType2.map((r) => parseInt(r.legacy_party_id, 10)));
  for (const r of skippedType2) {
    if (toCents(r.balance) !== 0) {
      throw new Error(`Skipped party ${r.legacy_party_id} (${r.name}) has non-zero balance ${r.balance}`);
    }
  }
  const entriesForSkipped = leRows.filter((e) => skippedIds.has(parseInt(e.legacy_party_id, 10)));
  if (entriesForSkipped.length > 0) {
    throw new Error(`Skipped type=2 parties have ${entriesForSkipped.length} ledger entries!`);
  }
  console.log(`Skipped legacy_name_type=2 rows: ${skippedType2.length} (${skippedType2.map((r) => `${r.legacy_party_id}:${r.name}`).join(', ')})`);
  console.log(`Active mapped parties: ${activePbRows.length}`);

  // 3. Validate ledger entries & balance totals per party
  const computedCentsByParty = new Map();
  let totalDebitCents = 0;
  let totalCreditCents = 0;

  // Order by date, then legacy_txn_id (Rule 8)
  const sortedEntries = [...leRows].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return parseInt(a.legacy_txn_id, 10) - parseInt(b.legacy_txn_id, 10);
  });

  for (const e of sortedEntries) {
    const pid = parseInt(e.legacy_party_id, 10);
    const dCents = toCents(e.debit);
    const cCents = toCents(e.credit);
    totalDebitCents += dCents;
    totalCreditCents += cCents;
    computedCentsByParty.set(pid, (computedCentsByParty.get(pid) || 0) + (dCents - cCents));
  }

  let recCount = 0;
  let recCents = 0;
  let payCount = 0;
  let payCents = 0;
  const mismatches = [];

  for (const p of activePbRows) {
    const pid = parseInt(p.legacy_party_id, 10);
    const csvCents = toCents(p.balance);
    const compCents = computedCentsByParty.get(pid) || 0;
    if (Math.abs(csvCents - compCents) > 5) {
      mismatches.push({
        legacy_party_id: pid,
        name: p.name,
        csvBalance: centsToDecimalStr(csvCents),
        computedBalance: centsToDecimalStr(compCents),
        diff: centsToDecimalStr(compCents - csvCents),
      });
    }
    if (compCents > 0) {
      recCount++;
      recCents += compCents;
    } else if (compCents < 0) {
      payCount++;
      payCents += Math.abs(compCents);
    }
  }

  console.log('--- Verification Summary ---');
  console.log(`Parties: ${activePbRows.length} (expected 2477)`);
  console.log(`Ledger entries: ${sortedEntries.length} (expected 79777)`);
  console.log(`Ledger items: ${liRows.length} (expected 322678)`);
  console.log(`Total debit: ${centsToDecimalStr(totalDebitCents)} (expected 416295783.96)`);
  console.log(`Total credit: ${centsToDecimalStr(totalCreditCents)} (expected 415914787.75)`);
  console.log(`Receivable: ${recCount} parties, ${centsToDecimalStr(recCents)} (expected 85, 2129377.50)`);
  console.log(`Payable: ${payCount} parties, ${centsToDecimalStr(payCents)} (expected 31, 1748381.29)`);
  console.log(`Net: ${centsToDecimalStr(recCents - payCents)} (expected 380996.21)`);
  console.log(`Balance mismatches (> 0.05): ${mismatches.length}`);
  if (mismatches.length) {
    console.log('Mismatches:', mismatches.slice(0, 20));
  }

  // 4. Match existing Customers & Suppliers in company
  const [dbCusts, dbSupps] = await Promise.all([
    prisma.customer.findMany({
      where: { companyId: args.companyId },
      select: { id: true, name: true, phone: true, notes: true, isActive: true, isDeleted: true },
    }),
    prisma.supplier.findMany({
      where: { companyId: args.companyId },
      select: { id: true, name: true, phone: true, notes: true, status: true },
    }),
  ]);

  const custByNoteId = new Map();
  const custByPhoneName = new Map();
  for (const c of dbCusts) {
    const m = (c.notes || '').match(/name_id\s+(\d+)/);
    if (m) custByNoteId.set(parseInt(m[1], 10), c);
    const key = `${normPhone(c.phone)}|${normName(c.name)}`;
    if (!custByPhoneName.has(key)) custByPhoneName.set(key, c);
  }

  const suppByNoteId = new Map();
  const suppByPhoneName = new Map();
  for (const s of dbSupps) {
    const m = (s.notes || '').match(/name_id\s+(\d+)/);
    if (m) suppByNoteId.set(parseInt(m[1], 10), s);
    const key = `${normPhone(s.phone)}|${normName(s.name)}`;
    if (!suppByPhoneName.has(key)) suppByPhoneName.set(key, s);
  }

  const partyRecords = [];
  const custIdsToArchive = [];
  const suppIdsToArchive = [];

  for (const p of activePbRows) {
    const pid = parseInt(p.legacy_party_id, 10);
    const role = String(p.role).trim().toUpperCase();
    const key = `${normPhone(p.phone)}|${normName(p.name)}`;
    const matchedCust = custByNoteId.get(pid) || custByPhoneName.get(key) || null;
    const matchedSupp = suppByNoteId.get(pid) || suppByPhoneName.get(key) || null;

    let customerId = null;
    let supplierId = null;

    if (role === 'CUSTOMER' || role === 'UNKNOWN') {
      customerId = matchedCust?.id || null;
      if (matchedSupp) suppIdsToArchive.push(matchedSupp.id);
    } else if (role === 'SUPPLIER') {
      supplierId = matchedSupp?.id || null;
      if (matchedCust) custIdsToArchive.push(matchedCust.id);
    } else if (role === 'BOTH') {
      customerId = matchedCust?.id || null;
      supplierId = matchedSupp?.id || null;
    }

    partyRecords.push({
      id: randomUUID(),
      companyId: args.companyId,
      legacyPartyId: pid,
      name: String(p.name).trim(),
      role,
      phone: String(p.phone || '').trim() || null,
      address: String(p.address || '').trim() || null,
      legacyNameType: parseInt(p.legacy_name_type || '1', 10),
      creditLimit: p.credit_limit ? String(p.credit_limit).trim() : null,
      importedBalance: (toCents(p.balance) / 100).toFixed(4),
      customerId,
      supplierId,
      updatedAt: new Date(),
    });
  }

  // Also archive 112 (RENTS) & 113 (SALARIES) from suppliers if they have 0 txns
  for (const r of skippedType2) {
    const pid = parseInt(r.legacy_party_id, 10);
    const s = suppByNoteId.get(pid);
    if (s) suppIdsToArchive.push(s.id);
  }

  // Safety check: only archive records with 0 transactions
  const [cInv, cPos, cPay, sInv, sExp, sBill, sPo, sPay] = await Promise.all([
    prisma.salesInvoice.findMany({ where: { companyId: args.companyId, customerId: { in: custIdsToArchive } }, select: { customerId: true } }),
    prisma.pOSSale.findMany({ where: { companyId: args.companyId, customerId: { in: custIdsToArchive } }, select: { customerId: true } }),
    prisma.salesPaymentReceived.findMany({ where: { companyId: args.companyId, customerId: { in: custIdsToArchive } }, select: { customerId: true } }),
    prisma.purchaseInvoice.findMany({ where: { companyId: args.companyId, supplierId: { in: suppIdsToArchive } }, select: { supplierId: true } }),
    prisma.expense.findMany({ where: { companyId: args.companyId, vendorId: { in: suppIdsToArchive } }, select: { vendorId: true } }),
    prisma.bill.findMany({ where: { companyId: args.companyId, vendorId: { in: suppIdsToArchive } }, select: { vendorId: true } }),
    prisma.purchaseOrder.findMany({ where: { companyId: args.companyId, supplierId: { in: suppIdsToArchive } }, select: { supplierId: true } }),
    prisma.purchasePaymentMake.findMany({ where: { companyId: args.companyId, supplierId: { in: suppIdsToArchive } }, select: { supplierId: true } }),
  ]);

  const busyCustIds = new Set([...cInv, ...cPos, ...cPay].map((x) => x.customerId));
  const busySuppIds = new Set([
    ...sInv.map((x) => x.supplierId),
    ...sExp.map((x) => x.vendorId),
    ...sBill.map((x) => x.vendorId),
    ...sPo.map((x) => x.supplierId),
    ...sPay.map((x) => x.supplierId),
  ]);

  const safeCustArchive = custIdsToArchive.filter((id) => !busyCustIds.has(id));
  const safeSuppArchive = suppIdsToArchive.filter((id) => !busySuppIds.has(id));

  console.log('--- Party Mapping & Archive Plan ---');
  console.log(`Mapped Customer links: ${partyRecords.filter((p) => p.customerId).length}`);
  console.log(`Mapped Supplier links: ${partyRecords.filter((p) => p.supplierId).length}`);
  console.log(`Extra Customer records to archive (SUPPLIER-only, 0 txns): ${safeCustArchive.length}`);
  console.log(`Extra Supplier records to archive (CUSTOMER/UNKNOWN + 112/113, 0 txns): ${safeSuppArchive.length}`);

  // Check item names mapping
  let unmatchedItems = 0;
  for (const li of liRows) {
    const iid = parseInt(li.legacy_item_id, 10);
    if (!itemNameById.has(iid)) unmatchedItems++;
  }
  console.log(`Unmatched legacy_item_id in items.csv: ${unmatchedItems}`);

  if (!args.apply) {
    console.log('\nDry run complete. Re-run with --apply to execute transactional import.');
    await prisma.$disconnect();
    return;
  }

  // 5. Prepare entry and item rows
  const partyUuidByLegacyId = new Map(partyRecords.map((p) => [p.legacyPartyId, p.id]));
  const entryUuidByTxnId = new Map();
  const entryRecords = [];

  for (const e of sortedEntries) {
    const pid = parseInt(e.legacy_party_id, 10);
    const tid = parseInt(e.legacy_txn_id, 10);
    const partyId = partyUuidByLegacyId.get(pid);
    if (!partyId) {
      throw new Error(`Missing LegacyParty for legacy_party_id=${pid}, legacy_txn_id=${tid}`);
    }
    const id = randomUUID();
    entryUuidByTxnId.set(tid, id);
    entryRecords.push({
      id,
      companyId: args.companyId,
      partyId,
      legacyPartyId: pid,
      legacyTxnId: tid,
      date: parseEntryDate(e.date),
      type: String(e.type).trim(),
      refNo: String(e.ref_no || '').trim() || null,
      debit: (toCents(e.debit) / 100).toFixed(4),
      credit: (toCents(e.credit) / 100).toFixed(4),
      runningBalance: (toCents(e.running_balance) / 100).toFixed(4),
      description: String(e.description || '').trim(),
    });
  }

  const itemLineRecords = [];
  for (const li of liRows) {
    const tid = parseInt(li.legacy_txn_id, 10);
    const lid = parseInt(li.legacy_line_id, 10);
    const iid = parseInt(li.legacy_item_id, 10);
    const uid = li.legacy_unit_id ? parseInt(li.legacy_unit_id, 10) : null;
    const entryId = entryUuidByTxnId.get(tid);
    if (!entryId) {
      throw new Error(`Missing LegacyLedgerEntry for legacy_txn_id=${tid}, legacy_line_id=${lid}`);
    }
    itemLineRecords.push({
      id: randomUUID(),
      companyId: args.companyId,
      entryId,
      legacyLineId: lid,
      legacyTxnId: tid,
      legacyItemId: iid,
      itemName: itemNameById.get(iid) || `Item #${iid}`,
      quantity: String(li.quantity || '0').trim(),
      unitPrice: String(li.unit_price || '0').trim(),
      lineTotal: String(li.line_total || '0').trim(),
      tax: String(li.tax || '0').trim(),
      discount: String(li.discount || '0').trim(),
      legacyUnitId: Number.isFinite(uid) ? uid : null,
      unitName: Number.isFinite(uid) ? unitMap.get(uid) || null : null,
    });
  }

  // 6. Execute inside a single database transaction
  console.log('\nStarting transactional import...');
  await prisma.$transaction(
    async (tx) => {
      // Insert parties
      await tx.legacyParty.createMany({
        data: partyRecords,
        skipDuplicates: true,
      });

      // Re-fetch party UUIDs in case some already existed (idempotent re-run)
      const existingParties = await tx.legacyParty.findMany({
        where: { companyId: args.companyId },
        select: { id: true, legacyPartyId: true },
      });
      const dbPartyUuid = new Map(existingParties.map((p) => [p.legacyPartyId, p.id]));
      for (const er of entryRecords) {
        er.partyId = dbPartyUuid.get(er.legacyPartyId);
      }

      // Insert ledger entries in batches of 5000
      const BATCH = 5000;
      for (let i = 0; i < entryRecords.length; i += BATCH) {
        await tx.legacyLedgerEntry.createMany({
          data: entryRecords.slice(i, i + BATCH),
          skipDuplicates: true,
        });
      }

      // Re-fetch entry UUIDs for idempotency
      const existingEntries = await tx.legacyLedgerEntry.findMany({
        where: { companyId: args.companyId },
        select: { id: true, legacyTxnId: true },
      });
      const dbEntryUuid = new Map(existingEntries.map((e) => [e.legacyTxnId, e.id]));
      for (const ir of itemLineRecords) {
        ir.entryId = dbEntryUuid.get(ir.legacyTxnId);
      }

      // Insert item lines in batches of 5000
      for (let i = 0; i < itemLineRecords.length; i += BATCH) {
        await tx.legacyLedgerItem.createMany({
          data: itemLineRecords.slice(i, i + BATCH),
          skipDuplicates: true,
        });
      }

      // Archive extra Customer & Supplier records (never delete)
      if (safeCustArchive.length > 0) {
        await tx.customer.updateMany({
          where: { companyId: args.companyId, id: { in: safeCustArchive } },
          data: { isActive: false, isDeleted: true, status: 'Archived' },
        });
      }
      if (safeSuppArchive.length > 0) {
        await tx.supplier.updateMany({
          where: { companyId: args.companyId, id: { in: safeSuppArchive } },
          data: { status: 'archived' },
        });
      }
    },
    { maxWait: 30000, timeout: 600000 }
  );

  // 7. Post-import DB verification
  const [pCount, eCount, iCount, activeCust, archivedCust, activeSupp, archivedSupp] = await Promise.all([
    prisma.legacyParty.count({ where: { companyId: args.companyId } }),
    prisma.legacyLedgerEntry.count({ where: { companyId: args.companyId } }),
    prisma.legacyLedgerItem.count({ where: { companyId: args.companyId } }),
    prisma.customer.count({ where: { companyId: args.companyId, isActive: true, isDeleted: false } }),
    prisma.customer.count({ where: { companyId: args.companyId, isDeleted: true } }),
    prisma.supplier.count({ where: { companyId: args.companyId, status: { not: 'archived' } } }),
    prisma.supplier.count({ where: { companyId: args.companyId, status: 'archived' } }),
  ]);
  console.log('--- Post-Import DB Counts ---');
  console.log({ pCount, eCount, iCount, activeCust, archivedCust, activeSupp, archivedSupp });

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});

