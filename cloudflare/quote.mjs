import {rows,one,Transaction,check} from './store.mjs';

const money=value=>'$ '+new Intl.NumberFormat('es-CO',{minimumFractionDigits:0,maximumFractionDigits:0}).format(Number(value||0)/100);
const displayQuantity=line=>['m','litro','libra'].includes(line.unit)?Number(line.qty)/1000:Number(line.qty);
const priceUnit=line=>line.unit==='g'?(Number(line.price_basis||1000)===500?'libra (500 g)':'kg'):(line.unit||'und');
const pdfSafe=value=>String(value??'').normalize('NFC').replace(/[\\()]/g,char=>'\\'+char).replace(/[^\x20-\xFF]/g,'?');
const encoded=value=>Uint8Array.from([...String(value)].map(char=>{const code=char.charCodeAt(0);return code<=255?code:63}));
const wrap=(value,limit)=>{const words=String(value??'').trim().split(/\s+/).filter(Boolean),result=[];let current='';for(let word of words){while(word.length>limit){if(current){result.push(current);current=''}result.push(word.slice(0,limit));word=word.slice(limit)}if((current+' '+word).trim().length>limit){if(current)result.push(current);current=word}else current=(current+' '+word).trim()}if(current)result.push(current);return result.length?result:['']};

export async function hardwareQuoteData(db,b,id){
 check(b===2,'Las cotizaciones están disponibles únicamente en ferretería');
 const tx=new Transaction(db,0),business=await one(db,'SELECT * FROM businesses WHERE id=2'),quote=await tx.scoped('quotes',id,2);
 quote.lines=JSON.parse(quote.lines||'[]');
 quote.customer=quote.customer_id?await tx.scoped('customers',quote.customer_id,2):null;
 quote.operator=(await one(db,'SELECT name FROM users WHERE id=?',[quote.user_id]))?.name||'';
 quote.code='COT-'+String(quote.id).padStart(6,'0');
 return {business,quote};
}

export function buildQuotePdfDocument(business,quote,logoBytes=null){
 const pages=[];let commands=[],y=0;
 const text=(x,at,size,value,bold=false,color='0 0 0')=>commands.push(`${color} rg BT /${bold?'F2':'F1'} ${size} Tf ${x} ${at} Td (${pdfSafe(value)}) Tj ET`);
 const line=(x1,y1,x2,y2,color='.82 .75 .36',width=.6)=>commands.push(`${color} RG ${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
 const rect=(x,at,width,height,color)=>commands.push(`${color} rg ${x} ${at} ${width} ${height} re f`);
 const drawLogo=()=>{
  if(logoBytes?.length)commands.push('q 360 0 0 120 126 657 cm /Im1 Do Q');
  else{rect(42,674,528,78,'1 .86 0');text(74,704,25,'FERREMONTAÑITAS',true,'0 0 0');}
 };
 const pageHeader=(firstPage=false)=>{
  commands=[];
  if(firstPage)drawLogo();
  else{rect(0,734,612,58,'1 .86 0');text(42,755,19,business.name||'FERREMONTAÑITAS',true,'0 0 0');text(468,757,11,quote.code,true,'0 0 0');}
  const titleY=firstPage?632:708,ruleY=firstPage?622:698,detailsY=firstPage?605:681,addressY=firstPage?590:666;
  text(42,titleY,20,'COTIZACIÓN COMERCIAL',true,'.20 .18 .10');
  text(460,titleY+1,12,quote.code,true,'.20 .18 .10');
  line(42,ruleY,570,ruleY,'1 .76 0',3);
  text(42,detailsY,8,`NIT: ${business.nit||'No registrado'}`);
  text(205,detailsY,8,`Teléfono: ${business.phone||'No registrado'}`);
  text(390,detailsY,8,`Fecha: ${String(quote.created||'').slice(0,10)}`);
  text(42,addressY,8,`Dirección: ${business.address||'No registrada'}`);
  text(390,addressY,8,`Válida hasta: ${quote.valid_until||''}`);
  y=firstPage?557:633;
 };
 const customerBox=()=>{
  rect(42,y-45,528,55,'.99 .98 .92');line(42,y+10,570,y+10,'.75 .65 .24',.8);
  text(50,y-3,8,'COTIZACIÓN PARA',true,'.40 .30 .05');
  text(50,y-20,11,quote.customer?.name||'Consumidor final',true);
  text(50,y-35,8,`Documento: ${quote.customer?.document||'No registrado'}  |  Teléfono: ${quote.customer?.phone||'No registrado'}`);
  text(360,y-20,8,`Asesor: ${quote.operator||'No registrado'}`);
  y-=67;
 };
 const tableHeader=()=>{
  rect(42,y-20,528,24,'.16 .15 .10');
  text(48,y-13,8,'#',true,'1 1 1');text(68,y-13,8,'CÓDIGO',true,'1 1 1');text(145,y-13,8,'PRODUCTO / DESCRIPCIÓN',true,'1 1 1');
  text(350,y-13,8,'CANT.',true,'1 1 1');text(389,y-13,8,'UNIDAD',true,'1 1 1');text(438,y-13,8,'V. UNIT.',true,'1 1 1');text(515,y-13,8,'SUBTOTAL',true,'1 1 1');
  y-=28;
 };
 const footer=()=>{line(42,55,570,55,'.82 .78 .62',.5);text(42,39,7,'Cotización comercial. Los precios y la disponibilidad aplican durante la vigencia indicada.');text(42,27,7,`${business.name||'FERREMONTAÑITAS'} · ${business.email||''}`,true,'.35 .32 .23');};
 const finish=()=>{footer();pages.push(commands.join('\n'));pageHeader(false);tableHeader();};

 pageHeader(true);customerBox();tableHeader();
 quote.lines.forEach((item,index)=>{
  const names=wrap(item.name||item.description||'Producto',34).slice(0,2),detailValue=item.description&&item.description!==item.name?item.description:'',details=detailValue?wrap(detailValue,42).slice(0,1):[],height=Math.max(24,10+(names.length+details.length)*9);
  if(y-height<125)finish();
  text(48,y-13,8,String(index+1));text(68,y-13,7,item.sku||'—');
  names.forEach((part,i)=>text(145,y-11-i*9,8,part,i===0));
  details.forEach((part,i)=>text(145,y-11-(names.length+i)*9,7,part,false,'.35 .33 .27'));
  text(350,y-13,8,String(displayQuantity(item)));text(389,y-13,8,priceUnit(item));text(430,y-13,8,money(item.price));text(508,y-13,8,money(item.total),true);
  line(42,y-height,570,y-height,'.88 .85 .73',.4);y-=height;
 });
 if(y<175)finish();
 y-=18;text(340,y,10,'TOTAL COTIZACIÓN',true,'.34 .26 .05');text(485,y,12,money(quote.total),true,'.34 .26 .05');line(335,y-10,570,y-10,'1 .76 0',2);y-=28;
 text(42,y,9,'OBSERVACIONES Y CONDICIONES',true,'.40 .30 .05');y-=15;
 for(const part of wrap(quote.note||'Precios sujetos a vigencia y disponibilidad. Esta cotización no reserva inventario.',92).slice(0,5)){text(42,y,8,part);y-=12;}
 footer();pages.push(commands.join('\n'));

 const objects=[null,'<< /Type /Catalog /Pages 2 0 R >>'],pageStart=3,fontRegular=pageStart+pages.length*2,fontBold=fontRegular+1,imageId=logoBytes?.length?fontBold+1:null;
 objects[2]=`<< /Type /Pages /Kids [${pages.map((_,index)=>`${pageStart+index*2} 0 R`).join(' ')}] /Count ${pages.length} >>`;
 pages.forEach((content,index)=>{
  const pageId=pageStart+index*2,streamId=pageId+1,xObject=imageId?` /XObject << /Im1 ${imageId} 0 R >>`:'';
  objects[pageId]=`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontRegular} 0 R /F2 ${fontBold} 0 R >>${xObject} >> /Contents ${streamId} 0 R >>`;
  objects[streamId]={stream:encoded(content),dictionary:''};
 });
 objects[fontRegular]='<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
 objects[fontBold]='<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
 if(imageId)objects[imageId]={stream:logoBytes,dictionary:'/Type /XObject /Subtype /Image /Width 2169 /Height 725 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode'};
 const chunks=[encoded('%PDF-1.4\n')],offsets=[0];let length=chunks[0].length;
 for(let id=1;id<objects.length;id++){
  offsets[id]=length;let body;
  if(objects[id]?.stream){const stream=objects[id].stream,dict=objects[id].dictionary||'';body=new Uint8Array([...encoded(`${id} 0 obj\n<< ${dict} /Length ${stream.length} >>\nstream\n`),...stream,...encoded('\nendstream\nendobj\n')]);}
  else body=encoded(`${id} 0 obj\n${objects[id]}\nendobj\n`);
  chunks.push(body);length+=body.length;
 }
 const xref=length;let tail=`xref\n0 ${objects.length}\n0000000000 65535 f \n`;
 for(let id=1;id<objects.length;id++)tail+=`${String(offsets[id]).padStart(10,'0')} 00000 n \n`;
 tail+=`trailer << /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;chunks.push(encoded(tail));
 const output=new Uint8Array(chunks.reduce((sum,item)=>sum+item.length,0));let offset=0;for(const chunk of chunks){output.set(chunk,offset);offset+=chunk.length}return output;
}

export async function quotePdf(db,b,id,logoBytes=null){const {business,quote}=await hardwareQuoteData(db,b,id);return buildQuotePdfDocument(business,quote,logoBytes);}
