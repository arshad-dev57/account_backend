'use strict';

function clip(value, max = 80) {
  return String(value ?? '').trim().slice(0, max);
}

function eyePower(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    sph: clip(src.sph, 12),
    cyl: clip(src.cyl, 12),
    axis: clip(src.axis, 8),
    add: clip(src.add, 12),
    va: clip(src.va, 16),
    pd: clip(src.pd, 12),
    bc: clip(src.bc, 12),
    dia: clip(src.dia, 12),
  };
}

function glassesBlock(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    od: eyePower(src.od),
    os: eyePower(src.os),
    lensType: clip(src.lensType, 40),
    lensMaterial: clip(src.lensMaterial, 40),
    coating: clip(src.coating, 60),
    frameBrand: clip(src.frameBrand, 60),
    frameModel: clip(src.frameModel, 60),
    frameColor: clip(src.frameColor, 40),
    frameSize: clip(src.frameSize, 40),
    frameMaterial: clip(src.frameMaterial, 40),
  };
}

function contactsBlock(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    od: eyePower(src.od),
    os: eyePower(src.os),
    brand: clip(src.brand, 60),
    replacement: clip(src.replacement, 40),
    wearSchedule: clip(src.wearSchedule, 40),
    solution: clip(src.solution, 60),
  };
}

function hasEyeValues(eye) {
  return Boolean(eye && (eye.sph || eye.cyl || eye.axis || eye.add || eye.bc || eye.dia || eye.pd));
}

function hasOpticalData(profile) {
  if (!profile || typeof profile !== 'object') return false;
  const g = profile.glasses || {};
  const c = profile.contactLenses || {};
  return Boolean(
    profile.dateOfBirth ||
      profile.lastEyeExamDate ||
      profile.nextEyeExamDate ||
      profile.doctorName ||
      profile.clinicName ||
      profile.pd ||
      profile.notes ||
      hasEyeValues(g.od) ||
      hasEyeValues(g.os) ||
      g.lensType ||
      g.frameBrand ||
      g.frameModel ||
      hasEyeValues(c.od) ||
      hasEyeValues(c.os) ||
      c.brand
  );
}

function snapshotForHistory(profile) {
  return {
    savedAt: new Date().toISOString(),
    lastEyeExamDate: profile.lastEyeExamDate || '',
    doctorName: profile.doctorName || '',
    pd: profile.pd || '',
    glasses: profile.glasses,
    contactLenses: profile.contactLenses,
  };
}

function sameRx(a, b) {
  try {
    return JSON.stringify({
      glasses: a?.glasses || {},
      contactLenses: a?.contactLenses || {},
      pd: a?.pd || '',
    }) === JSON.stringify({
      glasses: b?.glasses || {},
      contactLenses: b?.contactLenses || {},
      pd: b?.pd || '',
    });
  } catch {
    return false;
  }
}

function sanitizeOpticalProfile(raw, previous) {
  if (raw == null || raw === '') return previous || null;
  const src = typeof raw === 'object' ? raw : {};
  const next = {
    dateOfBirth: clip(src.dateOfBirth, 20),
    lastEyeExamDate: clip(src.lastEyeExamDate, 20),
    nextEyeExamDate: clip(src.nextEyeExamDate, 20),
    doctorName: clip(src.doctorName, 80),
    clinicName: clip(src.clinicName, 80),
    pd: clip(src.pd, 12),
    notes: clip(src.notes, 500),
    glasses: glassesBlock(src.glasses),
    contactLenses: contactsBlock(src.contactLenses),
    history: Array.isArray(src.history) ? src.history.slice(0, 12) : [],
  };

  const prev = previous && typeof previous === 'object' ? previous : null;
  if (prev && hasOpticalData(prev) && !sameRx(prev, next)) {
    const history = [snapshotForHistory(prev), ...(Array.isArray(prev.history) ? prev.history : [])];
    next.history = history.slice(0, 12);
  } else if (prev && Array.isArray(prev.history) && !next.history.length) {
    next.history = prev.history.slice(0, 12);
  }

  return hasOpticalData(next) || next.history.length ? next : null;
}

function opticalSummary(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const g = profile.glasses || {};
  const parts = [];
  if (g.od?.sph || g.os?.sph) {
    parts.push(`Glasses OD ${g.od?.sph || '—'} / OS ${g.os?.sph || '—'}`);
  }
  if (g.frameBrand || g.frameModel) {
    parts.push([g.frameBrand, g.frameModel].filter(Boolean).join(' '));
  }
  const c = profile.contactLenses || {};
  if (c.od?.sph || c.os?.sph || c.brand) {
    parts.push(`CL ${c.brand || ''} OD ${c.od?.sph || '—'} / OS ${c.os?.sph || '—'}`.trim());
  }
  if (profile.lastEyeExamDate) parts.push(`Exam ${profile.lastEyeExamDate}`);
  return parts.join(' · ');
}

module.exports = {
  sanitizeOpticalProfile,
  opticalSummary,
  hasOpticalData,
};
