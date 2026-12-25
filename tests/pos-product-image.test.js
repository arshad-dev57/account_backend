const test = require('node:test');
const assert = require('node:assert/strict');
const calls = [];
function stub(name, exports) {
  require.cache[require.resolve(name)] = { loaded: true, exports };
}
stub('../prisma/client', {product: {
  findFirst: async ({where}) => where.companyId === 'a' && where.id === 'p' ? {id:'p'} : null,
  update: async args => { calls.push(args); return args.data; }
}});
stub('../config/cloudinary', {cloudinary:{uploader:{
  upload: async (data, options) => {
    calls.push(options.public_id);
    return {secure_url:'https://cdn/photo.jpg'};
  }
}}});
stub('../pos/sync/masterDataChangeLog', {recordProductChange: async () => calls.push('change')});
const {saveProductImage} = require('../pos/controllers/productImageController');
async function save(id, companyId, imageBase64 = Buffer.from('ffd8ff000000000000000000','hex').toString('base64')) {
  calls.length = 0;
  return saveProductImage({params:{id}, user:{companyId,id:'u'}, body:{imageBase64}}, {
    status(code){this.code = code; return this;},
    json(body){return this.code || body.data;}
  });
}
test('reject foreign products and invalid images before upload', async () => {
  assert.equal(await save('p','b'),404);
  assert.deepEqual(calls,[]);
  assert.equal(await save('p','a','/device/file.jpg'),400);
  assert.deepEqual(calls,[]);
});
test('local item backs up photo without stock changes', async () => {
  assert.equal((await save('local-prod-123','a')).id,'local-prod-123');
  assert.deepEqual(calls,['warehouse/pos/YQ/local-prod-123']);
});
test('linked item updates only image and audit fields', async () => {
  await save('p','a');
  assert.deepEqual(calls[1],{where:{companyId:'a',id:'p'},data:{mainImage:'https://cdn/photo.jpg',updatedBy:'u'}});
  assert.equal(calls[2],'change');
});
