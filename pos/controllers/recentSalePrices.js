const db = require('../../prisma/client');

module.exports = async function recentSalePrices(req,res,next) {
  const companyId=req.user.companyId, productId=req.params.id;
  if (!companyId) return res.status(400).json({success:false,message:'Select a company first.'});
  try {
    const product=await db.product.findFirst({where:{companyId,id:productId},select:{productId:true}});
    if (!product) return res.status(404).json({success:false,message:'Item not found.'});
    const legacy=/^CSV-(\d+)$/.exec(product.productId || '');
    const limit=Math.min(Math.max(parseInt(req.query.limit)||5,1),500);
    const [pos,erp,imported]=await Promise.all([
      db.pOSSaleItem.findMany({where:{productId,posSale:{companyId,status:{in:['Completed','Returned']}}},
        orderBy:[{posSale:{createdAt:'desc'}},{id:'desc'}],take:limit,
        select:{unitPrice:true,unitName:true,posSale:{select:{createdAt:true,invoiceNumber:true}}}}),
      db.salesInvoiceItem.findMany({where:{productId,invoice:{companyId,posSaleId:null,isActive:true,isDeleted:false,invoiceStatus:{notIn:['Cancelled','Draft']}}},
        orderBy:[{invoice:{invoiceDate:'desc'}},{id:'desc'}],take:limit,
        select:{unitPrice:true,invoice:{select:{invoiceDate:true,invoiceNumber:true}}}}),
      legacy ? db.legacyLedgerItem.findMany({where:{companyId,legacyItemId:Number(legacy[1]),entry:{companyId,type:'SALE'}},
        orderBy:[{entry:{date:'desc'}},{legacyLineId:'desc'}],take:limit,
        select:{unitPrice:true,unitName:true,entry:{select:{date:true,refNo:true,legacyTxnId:true}}}}) : [],
    ]);
    const data=[
      ...pos.map(i=>({price:i.unitPrice,unit:i.unitName,date:i.posSale.createdAt,invoice:i.posSale.invoiceNumber})),
      ...erp.map(i=>({price:i.unitPrice,unit:null,date:i.invoice.invoiceDate,invoice:i.invoice.invoiceNumber})),
      ...imported.map(i=>({price:Number(i.unitPrice),unit:i.unitName,date:i.entry.date,invoice:i.entry.refNo || String(i.entry.legacyTxnId)})),
    ].sort((a,b)=>b.date-a.date).slice(0,limit);
    return res.json({success:true,data});
  } catch(e) {return next(e);}
};
