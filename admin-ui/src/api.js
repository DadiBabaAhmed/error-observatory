export const services = ['api-gateway','auth-service','payment-service','web-client','notification-service','postgres-primary']
export const severities = ['Critical','Warning','Info']
const titles = ['Upstream connection timed out','JWT signature validation failed','Payment provider returned 502','Unhandled promise rejection','Delivery retry limit exceeded','Connection pool exhausted']
const counts = [9,8,12,13,17,12,15,25,20,17,27,32,23,26,20,38,57,35,30,45,42,66,52,58]
const now = Date.now()
const events = counts.flatMap((count, bucket) => Array.from({length:count}, (_,j) => {
  const s = (j + bucket * 2) % services.length
  return {id:`ERR-${1040+bucket*100+j}`, trace:`req_${(854029+bucket*100+j).toString(16)}`, title:titles[s], service:services[s], severity:severities[j%10<2?0:j%10<6?1:2], status:j%7===0?'Resolved':'Open', time:now-(23-bucket)*3600000-j*31000}
})).sort((a,b)=>b.time-a.time)
const history = Array.from({length:29}, (_,i)=>events.filter((_,j)=>j%3===(i%3)).map(e=>({...e, id:`${e.id}-${i}`, trace:`${e.trace}_${i}`, time:e.time-(i+1)*86400000}))).flat()
// Replace the mock adapter with REST calls here; views consume the same record shape.
export const api = {
  listErrors:()=>[...events,...history],
  getTrace:e=>[
    ['Frontend','Browser request',18],['Gateway','Route matched · POST /v1/checkout',32],
    ['Server',e.service, e.severity==='Critical'?748:143],['Database','Connection pool query',41]
  ].map(([layer,name,duration],i)=>({layer,name,duration,status:i===2&&e.status==='Open'?'Error':'OK'}))
}
