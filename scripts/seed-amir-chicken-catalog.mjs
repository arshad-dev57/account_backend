/**
 * Seed suppliers + categorized products for info@accountingfirm.com (Marcell Technologies).
 * Run: node scripts/seed-amir-chicken-catalog.mjs
 */
import pg from 'pg';
import { randomUUID } from 'crypto';

const DATABASE_URL =
  process.env.DATABASE_URL || 'postgresql://glplanet@localhost:5432/erp_local_db';

const COMPANY_ID = '67b24486-211b-4b1c-926f-df5d4086b38b';
const USER_ID = 'e21bb08e-cd71-4463-bdfe-c5df12b5e761';
const DEFAULT_STOCK = 50;

const SUPPLIERS = [
  'Amir Chicken',
  'Lahori Chicken',
  'Shabbar Mutton',
  'Sheraz Mutton',
  'Ameer Sahab Mutton',
  'Salman Dispossible',
  'Razaq Koyla',
  'Al Murtaza trader pakola wa',
  'Furqan Dahi',
  'SS Masal',
  'Taha Yougurt',
  'BS Chemical',
  'N.N Enterprisess',
  'Asad Enterprises',
  'Malik Brothers',
  'Pakistan Bav Limited',
  'Springs Edibles PVT Limited',
  'Azhar Meat',
  'Jamal Gas',
  'Hassan Zai Vagetables',
  'Premier Aata',
  'Fry Me Fries',
  'I.H Packages',
  'Tawakkal Marketing (NUR PUR)',
];

/** @type {Record<string, { unit: string; fractional: boolean; stock: number; items: string[] }>} */
const CATALOG = {
  'Koyla Karahi': {
    unit: 'KG',
    fractional: true,
    stock: DEFAULT_STOCK,
    items: ['Mutton', 'Mughaz', 'Whole Chicken', 'Bonless Chicken', 'Prawn'],
  },
  'BAR B Q': {
    unit: 'KG',
    fractional: true,
    stock: DEFAULT_STOCK,
    items: [
      'Chicken Tikka Leg',
      'Chicken Drum Stick',
      'Bonless Chicken',
      'Beaf Meat',
      'Beaf Fat',
      'Chicken Tikka Chest',
    ],
  },
  COLDRING: {
    unit: 'Pcs',
    fractional: false,
    stock: DEFAULT_STOCK,
    items: [
      'Pepsi Regular Tin',
      'Pepsi Zero Regular Tin',
      '7up Regular Tin',
      '7up Zero Regular Tin',
      'Dew Regular Tin',
      'Mirinda Regular Tin',
      'Pakola Water Small',
      'Pakola Water Large',
      'Pakola Regular Tin',
      'Apple Sidra Regular Tin',
      '1.5 Coldrink',
    ],
  },
  Dairy: {
    unit: 'Pcs',
    fractional: false,
    stock: DEFAULT_STOCK,
    items: [
      'Good Milk',
      'Full Dairy Cream',
      'Yogurt (Dahi)',
      'Powder Milk',
      'Nur Pur Cream',
      'Unsalted Butter',
      'Nur Pur Milk',
      'Chedder Cheese',
      'Mozzarella Cheese',
    ],
  },
  'COOKING OIL': {
    unit: 'Ltr',
    fractional: true,
    stock: DEFAULT_STOCK,
    items: ['Tohfa Cooking Oil', 'Millan Palm Oil', 'Tohfa Ghee'],
  },
  SPICES: {
    unit: 'KG',
    fractional: true,
    stock: DEFAULT_STOCK,
    items: [
      'Cutter Mirch (karahi)',
      'Garam Masala (karahi)',
      'Garam Masala (BBQ)',
      'Black Pepper (karahi)',
      'White Pepper',
      'Chat Masala',
      'Mustard Powder',
      'Dhanya Powder',
      'Zeera Powder',
      'Coconut Powder',
      'Chicken Powder',
      'Laal Mirch Powder',
      'Black & White Pepper',
      'Imli Packet',
      'Acid (Sirka)',
      'Zeera Cutter',
      'Brown Onion',
      'Yeast',
      'Fish Masala',
      'Lal Mirch Sabut',
      'Green color',
      'Lal Color',
      'Zaeda Rang',
    ],
  },
  SAUCE: {
    unit: 'Pcs',
    fractional: false,
    stock: DEFAULT_STOCK,
    items: ['Ketchup 10 gm', 'Mayonnaise 2ltr', 'Ketchup', 'Chilli Gaelic', 'National Mayo'],
  },
  VAGETABEL: {
    unit: 'KG',
    fractional: true,
    stock: DEFAULT_STOCK,
    items: [
      'Tomato',
      'Cucumber',
      'Hari Mirch',
      'Onion',
      'Dhanya',
      'Adrak',
      'Lassan Chila howa',
      'Lemon',
      'Gobi',
      'Carrot',
      'Papaya',
      'Shimla Mirch',
      'Lassan Sabut',
      'Malir Mirch',
      'Chukandar',
      'Podina',
    ],
  },
  TANDOOR: {
    unit: 'KG',
    fractional: true,
    stock: DEFAULT_STOCK,
    items: ['Fine Ata', 'Chakki Ata', 'Meda', 'Namak', 'Soda', 'White Till', 'Sugar'],
  },
  Appetizer: {
    unit: 'KG',
    fractional: true,
    stock: DEFAULT_STOCK,
    items: [
      'Chicken',
      'Wings',
      'Fries',
      'Bread Crums',
      'Nuggets',
      'Fish Fillet',
      'Garlic Powder',
      'Adrak Powder',
      'Baking Powder',
      'Mustard Paste',
      'Black Paper',
      'White Pepper',
      'Tatri',
      'Salt / Namak',
      'Chicken Powder',
      'Lal Mirch Powder',
    ],
  },
  'Other Itmes': {
    unit: 'KG',
    fractional: true,
    stock: DEFAULT_STOCK,
    items: ['Koyla'],
  },
};

const UNIT_OVERRIDES = {
  'Yogurt (Dahi)': 'KG',
  'Chedder Cheese': 'KG',
  'Mozzarella Cheese': 'KG',
  'Powder Milk': 'KG',
  'Mayonnaise 2ltr': 'Ltr',
  'Imli Packet': 'Pcs',
  'Acid (Sirka)': 'Ltr',
  Yeast: 'Pcs',
  'Green color': 'Pcs',
  'Lal Color': 'Pcs',
  'Zaeda Rang': 'Pcs',
  'Ketchup 10 gm': 'Pcs',
  Namak: 'KG',
  Soda: 'KG',
  Sugar: 'KG',
  Nuggets: 'Pcs',
  Wings: 'KG',
  Fries: 'KG',
  'Bread Crums': 'KG',
  'Baking Powder': 'KG',
  'Mustard Paste': 'KG',
  Tatri: 'KG',
};

function slugify(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
}

async function main() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();

  try {
    await client.query('BEGIN');

    let loc = await client.query(
      `SELECT id FROM locations WHERE company_id = $1 AND is_deleted = false ORDER BY is_default DESC, created_at ASC LIMIT 1`,
      [COMPANY_ID]
    );
    let locationId = loc.rows[0]?.id;
    if (!locationId) {
      locationId = randomUUID();
      await client.query(
        `INSERT INTO locations (id, company_id, name, code, type, is_default, is_active, is_deleted, created_by, updated_at)
         VALUES ($1, $2, 'Main Warehouse', 'MAIN', 'Warehouse', true, true, false, $3, NOW())`,
        [locationId, COMPANY_ID, USER_ID]
      );
      console.log('Created Main Warehouse', locationId);
    } else {
      console.log('Using existing location', locationId);
    }

    const supplierIds = {};
    for (const name of SUPPLIERS) {
      const existing = await client.query(
        `SELECT id FROM suppliers WHERE company_id = $1 AND lower(name) = lower($2) LIMIT 1`,
        [COMPANY_ID, name]
      );
      if (existing.rows[0]) {
        supplierIds[name] = existing.rows[0].id;
        continue;
      }
      const id = randomUUID();
      await client.query(
        `INSERT INTO suppliers (id, name, company_name, country, payment_terms, status, created_by, company_id, updated_at)
         VALUES ($1, $2, $2, 'Pakistan', 'Net 30', 'active', $3, $4, NOW())`,
        [id, name, USER_ID, COMPANY_ID]
      );
      supplierIds[name] = id;
    }
    console.log(`Suppliers ready: ${Object.keys(supplierIds).length}`);

    let skuSeq = 100;
    const skuRes = await client.query(
      `SELECT sku FROM products WHERE company_id = $1 AND sku LIKE 'AF-%' ORDER BY sku DESC LIMIT 1`,
      [COMPANY_ID]
    );
    if (skuRes.rows[0]?.sku) {
      const n = parseInt(String(skuRes.rows[0].sku).replace(/\D/g, ''), 10);
      if (!Number.isNaN(n)) skuSeq = n + 1;
    }

    let createdProducts = 0;
    let skippedProducts = 0;

    for (const [categoryName, meta] of Object.entries(CATALOG)) {
      let cat = await client.query(
        `SELECT id FROM categories WHERE company_id = $1 AND lower(name) = lower($2) AND is_deleted = false LIMIT 1`,
        [COMPANY_ID, categoryName]
      );
      let categoryId = cat.rows[0]?.id;
      if (!categoryId) {
        categoryId = randomUUID();
        const slug = slugify(categoryName);
        const code = slug.toUpperCase().replace(/-/g, '_').slice(0, 20);
        await client.query(
          `INSERT INTO categories (id, name, slug, code, level, path, created_by, company_id, is_active, is_deleted, sync_status, updated_at)
           VALUES ($1, $2, $3, $4, 1, $3, $5, $6, true, false, 'SYNCED', NOW())`,
          [categoryId, categoryName, slug, code, USER_ID, COMPANY_ID]
        );
      }

      for (const itemName of meta.items) {
        const unit = UNIT_OVERRIDES[itemName] || meta.unit;
        const fractional = unit === 'KG' || unit === 'Ltr' || meta.fractional;
        const stock = meta.stock;

        const dup = await client.query(
          `SELECT id FROM products
           WHERE company_id = $1 AND lower(name) = lower($2) AND lower(coalesce(category_name,'')) = lower($3)
           LIMIT 1`,
          [COMPANY_ID, itemName, categoryName]
        );
        if (dup.rows[0]) {
          skippedProducts += 1;
          continue;
        }

        const productId = randomUUID();
        const sku = `AF-${String(skuSeq++).padStart(4, '0')}`;
        const cost = unit === 'Pcs' ? 50 : 200;
        const sell = unit === 'Pcs' ? 80 : 350;

        await client.query(
          `INSERT INTO products (
             id, name, sku, category_id, category_name,
             cost_price, selling_price, retail_price, wholesale_price,
             current_stock, opening_stock, available_stock, minimum_stock, maximum_stock,
             stock_unit_name, sales_unit_name, purchase_unit_name,
             allow_fractional_qty, track_inventory, item_type, show_in_pos,
             status, is_active, visibility, created_by, company_id,
             sync_status, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $7, $7,
             $8, $8, $8, 5, 500,
             $9, $9, $9,
             $10, true, 'INGREDIENT', true,
             'Active', true, true, $11, $12,
             'SYNCED', NOW()
           )`,
          [
            productId,
            itemName,
            sku,
            categoryId,
            categoryName,
            cost,
            sell,
            stock,
            unit,
            fractional,
            USER_ID,
            COMPANY_ID,
          ]
        );

        await client.query(
          `INSERT INTO product_stocks (
             id, company_id, product_id, location_id,
             current_stock, reserved_stock, available_stock, minimum_stock, reorder_level, updated_at
           ) VALUES ($1, $2, $3, $4, $5, 0, $5, 5, 10, NOW())`,
          [randomUUID(), COMPANY_ID, productId, locationId, stock]
        );

        createdProducts += 1;
      }
    }

    await client.query('COMMIT');
    console.log(`Done. Created products: ${createdProducts}, skipped existing: ${skippedProducts}`);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main();
