const prisma = require('../../prisma/client');
const { recordProductChange } = require('../sync/masterDataChangeLog');

const maxBytes = 5 * 1024 * 1024;

function imageDataUri(base64) {
  if (typeof base64 !== 'string' || !base64.length ||
      base64.length > Math.ceil(maxBytes / 3) * 4) return null;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length < 12 || bytes.length > maxBytes || bytes.toString('base64') !== base64) return null;
  let type;
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') type = 'jpeg';
  else if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') type = 'png';
  else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') type = 'webp';
  else if (bytes.toString('ascii', 4, 8) === 'ftyp' &&
    ['heic', 'heix', 'mif1', 'hevc'].includes(bytes.toString('ascii', 8, 12))) type = 'heic';
  else return null;
  return `data:image/${type};base64,${base64}`;
}

async function saveProductImage(req, res) {
  const { companyId, id: userId } = req.user;
  const id = req.params.id;
  if (!companyId || !userId) return res.status(403).json({ success: false, message: 'Select a company.' });
  const data = imageDataUri(req.body?.imageBase64);
  if (!data || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    return res.status(400).json({ success: false, message: 'Invalid product or photo. Maximum size is 5 MB.' });
  }
  try {
    const local = /^local-prod-\d+$/.test(id);
    const product = await prisma.product.findFirst({
      where: { companyId, ...(local ? { syncId: id } : { id }) },
      select: { id: true }
    });
    if (!product && !local) return res.status(404).json({ success: false, message: 'Product not found.' });

    // A device-only item can have a backed-up photo without creating ERP inventory.
    // Stable names make retries overwrite only this company's copy.
    const key = Buffer.from(String(companyId)).toString('base64url');
    const { cloudinary } = require('../../config/cloudinary');
    const uploaded = await cloudinary.uploader.upload(data, {
      resource_type: 'image', public_id: `warehouse/pos/${key}/${id}`,
      overwrite: true, invalidate: true, format: 'jpg',
      transformation: [{ width: 1024, height: 1024, crop: 'limit' }]
    });
    if (!uploaded.secure_url) throw new Error('Missing photo URL');
    if (product) {
      const saved = await prisma.product.update({
        where: { id: product.id, companyId },
        data: { mainImage: uploaded.secure_url, updatedBy: userId }
      });
      await recordProductChange(saved);
    }
    return res.json({ success: true, data: { id, companyId, url: uploaded.secure_url } });
  } catch (error) {
    console.error('[POS product image]', error.http_code || error.code || 'upload failed');
    return res.status(503).json({ success: false, message: 'Photo upload failed. Retry later.' });
  }
}

module.exports = { saveProductImage };
