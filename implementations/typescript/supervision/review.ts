// A restart must never turn a negative verdict into another chance to approve.
import { verifyDivergentDelivery } from '../src/Maxxing/native_delivery.ts';
export type Charge = {binding:string,prompt:string,attempts:number,raw?:string,failed?:boolean};
export async function reviewOnce(binding:string,prompt:string,prior:Charge|undefined,io:{
  save:(record:Charge)=>void, verify:()=>Promise<boolean>, current:()=>Promise<boolean>,
  authorize:()=>true|'hold'|'policy', infer:()=>Promise<string>, verdict:(raw:string)=>unknown
}) {
  const charge=prior??{binding,prompt,attempts:0};
  if(charge.binding!==binding || charge.prompt!==prompt || !Number.isSafeInteger(charge.attempts) ||
     charge.attempts<0 || charge.attempts>3)return 'evidence';
  if(charge.failed)return 'checks';
  if(charge.raw===undefined && charge.attempts>=3)return 'evidence';
  if(charge.raw!==undefined && !io.verdict(charge.raw))return 'review';
  let authority:true|'hold'|'policy'=true;
  const result=await verifyDivergentDelivery(binding,{
    async verify(){
      if(await io.verify()===true)return true;
      io.save({...charge,failed:true});
      return false;
    },
    current:io.current,
    async review(){
      if(charge.raw===undefined){
        authority=io.authorize();
        if(authority!==true)return undefined;
        charge.attempts++;
        io.save({...charge});
        charge.raw=await io.infer();
        io.save({...charge});
      }
      return io.verdict(charge.raw);
    }
  });
  if(authority!==true)return authority;
  return result==='approved'?{raw:charge.raw!}:result;
}
