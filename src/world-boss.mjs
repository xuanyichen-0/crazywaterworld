import { rewardData } from './missing-rewards.mjs';
import { claimOnce } from './extra-free-rewards.mjs';
import { fleetRecordReason, dispatchReservationReason, reserveDispatch, reconcileBossFleets } from './fleet-availability.mjs';
import { pendingPetrol } from './dispatch-preview.mjs';
import { exactAutomationId } from './automation-policy.mjs';
import { seasonRows } from './season-config.mjs';
import { prepareWorldBossLineups, markWorldBossLineupsDispatched, markWorldBossLineupsCancelled, recoverWorldBossLineups } from './world-boss-lineups.mjs';

const now=c=>Math.floor((Date.now()+(c.serverClockOffsetMs||0))/1000);
const day=t=>Math.floor((t+28800)/86400);
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const read=(c,n)=>c.request(n+'Request',{},n+'Response').then(rewardData);
// protobuf int64 可能是 Long 对象、字符串或 number，统一成安全整数；无法确认时返回 null。
const intOf=value=>{
 if(typeof value==='number')return Number.isSafeInteger(value)?value:null;
 if(typeof value==='string'&&/^\d+$/.test(value)){const n=Number(value);return Number.isSafeInteger(n)?n:null;}
 if(value&&typeof value==='object'&&typeof value.low==='number'&&typeof value.high==='number'){
  const n=value.high*4294967296+(value.low>>>0);return Number.isSafeInteger(n)?n:null;
 }
 return null;
};
// 战报 uid 是 int64，low 可能为负，不能用 String(Long) 当键。
const uidOf=value=>value&&typeof value==='object'&&typeof value.low==='number'
 ? value.low+':'+value.high : String(value??'');
const commas=n=>String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g,',');
// 首战键是第 1 轮，之后 :0/:1… 依次是第 2/3… 轮。
const roundOf=(key,baseKey)=>{
 const suffix=key.slice(baseKey.length);
 if(!suffix)return 1;
 const match=/^:(\d+)$/.exec(suffix);
 return match?Number(match[1])+2:null;
};
const isRoundKey=(key,baseKey)=>key===baseKey||(key.startsWith(baseKey+':')&&/^:\d+$/.test(key.slice(baseKey.length)));
function dailyCount(counters,time){
 if(!Array.isArray(counters))throw Error('世界Boss每日计数未同步');
 const matches=counters.filter(r=>r.type==='DAILY_WORLD_BOSS_TIMES');
 if(matches.length>1)throw Error('世界Boss每日计数重复');
 if(!matches.length)return 0;
 const r=matches[0];if(!integer(r.num)||!integer(r.updateTime)||r.updateTime>time)throw Error('世界Boss每日计数无效');
 if(r.num>0&&r.updateTime===0)throw Error('世界Boss计数日期未确认');
 return day(r.updateTime)===day(time)?r.num:0;
}
// 战报 CampaignWorldBossParams.damage 是这一轮（多队合击）造成的伤害。
// 只读最近几页，通常最新一轮就在第一页；读失败不能影响派遣本身。
async function readBossReportPages(client,{pages=4,timeoutMs=6000}={}){
 const reports=[];let total=null;
 for(let pageNo=0;pageNo<pages;pageNo++){
  let page;
  try{page=await client.request('CampaignReportsRequest',{pageNo},'CampaignReportsResponse',timeoutMs);}
  catch(error){return {reports,total,error:error.message};}
  if(!Array.isArray(page?.reports))return {reports,total,error:'战报列表未完整返回'};
  reports.push(...page.reports);
  if(Number.isSafeInteger(page.total))total=page.total;
  if(!page.reports.length||(total!==null&&reports.length>=total))break;
 }
 return {reports,total};
}
// 同一轮的时间窗是 [本轮 sentAt, 下一轮 sentAt)。世界Boss战报只有 bossId 和伤害，
// 没有舰队编号，多轮之间只能靠发送时间区分；跨秒边界的同一战报再用 uid 认领一次。
function roundDamageOf(reports,details,until,checkedAt,used=new Set()){
 let damage=0,pieces=0;const uids=[];
 for(const report of reports){
  if(report?.type!==5)continue;
  const boss=report.worldBoss;
  if(!boss||intOf(boss.bossId)!==details.bossId)continue;
  const at=intOf(report.createTime),value=intOf(boss.damage),uid=uidOf(report.uid);
  if(at===null||value===null||at<details.sentAt||at>checkedAt)continue;
  if(until!==null&&at>=until)continue;
  if(uid&&used.has(uid))continue;
  damage+=value;pieces+=1;if(uid)uids.push(uid);
 }
 return pieces?{damage,pieces,uids}:null;
}
// 每次检查先给上一轮补伤害：找到战报就写进账本并报一条「第 N 轮战果」，每轮只报一次。
async function reconcileRoundDamage(client,ledger,state,report,enabled){
 const baseKey=state.baseKey;
 if(!baseKey)return {changed:false};
 const today=day(state.checkedAt),records=ledger.keyRecords();
 const rounds=Object.entries(records)
  .filter(([key,record])=>isRoundKey(key,baseKey)&&record.details?.kind==='worldBossBatch')
  .map(([key,record])=>({key,record,at:intOf(record.details.sentAt)}))
  .filter(row=>row.at!==null&&row.record.details.day===today&&integer(row.record.details.bossId))
  .sort((a,b)=>a.at-b.at);
 const pending=rounds.filter(row=>intOf(row.record.details.damage)===null&&row.record.details.damageKnown!==false&&
  (row.record.confirmed||row.record.details.dispatchAccepted));
 if(!pending.length||!enabled())return {changed:false};
 const scan=await readBossReportPages(client);
 if(scan.error)return {changed:false};
 // 已核对轮次认领过的战报不再计入后面的轮次，避免两轮发送时间落在同一秒时重复。
 const used=new Set();
 for(const row of rounds){
  if(intOf(row.record.details.damage)===null)continue;
  for(const uid of row.record.details.damageUids??[])used.add(String(uid));
 }
 let changed=false;
 for(const row of pending){
  const details=row.record.details;
  if(!enabled())break;
  const next=rounds.find(other=>other.at>row.at&&other.record.details.bossId===details.bossId);
  const found=roundDamageOf(scan.reports,details,next?next.at:null,state.checkedAt,used);
  const round=integer(details.round)?details.round:roundOf(row.key,baseKey);
  if(found){
   let saved=false;
   try{saved=ledger.updateKeyDetails(row.key,{...details,damage:found.damage,damageAt:state.checkedAt,damagePieces:found.pieces,damageUids:found.uids});}catch{/* 记录已释放，跳过 */}
   if(!saved)continue;
   for(const uid of found.uids)used.add(uid);
   changed=true;
   report({label:'世界Boss第 '+round+' 轮战果',ok:true,status:'confirmed',note:'伤害 '+commas(found.damage)});
  }else if(state.checkedAt-row.at>=3600){
   // 战报可能被清空，或这一轮根本没打起来：标记后不再反复请求。
   let saved=false;
   try{saved=ledger.updateKeyDetails(row.key,{...details,damageKnown:false,damageMissingAt:state.checkedAt});}catch{/* 记录已释放，跳过 */}
   if(saved)report({label:'世界Boss第 '+round+' 轮战果',skipped:true,reason:'等待超过 1 小时仍未找到本轮战报，伤害无法核对'});
  }
 }
 return {changed};
}
// 设置页只读：今日已核对的伤害，只给最近 10 条和最高值，不请求游戏。
export function worldBossDamageHistory(ledger,player,time=Date.now()){
 if(!ledger||!player?.worldId)return {recent:[],max:0,count:0};
 const baseKey='world-boss:'+exactAutomationId(player.worldId)+':'+day(Math.floor(time/1000));
 const rows=Object.entries(ledger.keyRecords())
  .filter(([key,record])=>isRoundKey(key,baseKey)&&record.details?.kind==='worldBossBatch')
  .map(([key,record])=>({round:integer(record.details.round)?record.details.round:roundOf(key,baseKey),damage:intOf(record.details.damage)}))
  .filter(row=>row.damage!==null)
  .sort((a,b)=>(a.round??0)-(b.round??0));
 return {recent:rows.slice(-10),max:rows.reduce((m,row)=>Math.max(m,row.damage),0),count:rows.length};
}
export async function readWorldBoss(client,config,player,settings,ledger,{cityReservedFleetIds=null,ignoreLineupKeys=[]}={}){
 const snapshot={checkedAt:now(client),boss:null,count:null,fleets:[],fuel:null,cost:null,reason:'',stopForDay:false,retrySeconds:0,rounds:[],pendingDamage:0};
 const required=config?.tables?.ModuleOpenCfg?.data?.find(r=>r.moduleId==='世界')?.playerLevel;
 if(!required||!(player?.level>=required))return {...snapshot,reason:'尚未确认世界玩法开放'};
 const [boss,counters,own,water,bag]=await Promise.all(['WorldBossInfo','CounterInfo','MyFleets','OnWater','AllItem'].map(n=>read(client,n)));
 snapshot.boss=boss.info;snapshot.count=dailyCount(counters.counters,snapshot.checkedAt);
 const bossOpen=Boolean(boss.info&&integer(boss.info.bossId)&&boss.info.bossId>=1&&integer(boss.info.gridIdx)&&boss.info.gridIdx>=1);
 // 首领没开时不代表今天结束（可能晚些时候开放），放慢到 5 分钟再试，别停到明天
 if(!bossOpen){snapshot.reason='当前没有开放的世界Boss';snapshot.retrySeconds=300;}
 if(![own.fleets,water.building,bag.items].every(Array.isArray))throw Error('世界Boss派遣所需舰队、建筑或库存未同步');
 const fuel=bag.items.filter(r=>r.itemId==='汽油');
 snapshot.fuel=fuel.every(r=>integer(r.num))?fuel.reduce((n,r)=>n+r.num,0):null;
 snapshot.cost=config?.tables?.WorldParamCfg?.data?.find(r=>r.paramName==='进攻首领消耗汽油')?.paramValue;
 if(!integer(snapshot.fuel)||!integer(snapshot.cost))snapshot.reason||='世界Boss汽油消耗未确认';
 const p=settings.worldBoss;
 const records=Object.fromEntries(Object.entries(ledger.keyRecords()).filter(([key])=>!ignoreLineupKeys.includes(key)));
 snapshot.fleets=own.fleets.map(f=>({...f,reason:
  (p.fleetIds.length&&!p.fleetIds.includes(f.buildingId)?'未选择此舰队':'')||
  fleetRecordReason(records,f.buildingId,exactAutomationId(player.worldId))||(cityReservedFleetIds?.includes(f.buildingId)?'城战时段预留':dispatchReservationReason(client,settings,'worldBoss',f.buildingId,{ignoreOwners:cityReservedFleetIds===null?[]:['cityWar']}))||
  (!/^\d+远征船$/.test(f.buildingId)?'舰队编号未确认':f.state!==1||f.curGridIdx||f.treasureLootUid||f.chipWar?.rewardTs?'舰队正在执行其他任务':
   !integer(f.maxDura)||f.maxDura<1||!integer(f.durability)||f.durability<=0||f.durability<f.maxDura*p.minDurabilityPercent/100?'耐久不足或未同步':
   !water.building.some(b=>b.buildingId===f.buildingId&&b.level>0&&b.fleet?.formation?.heroPositions?.some(h=>h.heroId))&&!p.fleetPresets?.some(b=>b.buildingId===f.buildingId)?'缺少已保存的编队':'')}));
 const eligible=snapshot.fleets.filter(f=>!f.reason);
 snapshot.selectedFleetIds=(p.fleetIds.length?eligible:eligible.slice(0,1)).map(f=>f.buildingId);
 snapshot.totalCost=snapshot.cost*snapshot.selectedFleetIds.length;
 // 反复派遣：首战仍用当天的键（旧账本可直接接续），之后每轮用 :0/:1… 依次递增，
 // 上一次结果没核对完就停在那个键上，不会重复派出。
 const repeat=Boolean(p.repeat);
 const repeatLimit=Math.max(0,Number(p.repeatLimit)||0);
 const baseKey='world-boss:'+exactAutomationId(player.worldId)+':'+day(snapshot.checkedAt);
 let nextKey=baseKey;
 if(repeat&&ledger.hasKey(baseKey)){
  const records=ledger.keyRecords();
  let seq=0,last=baseKey;
  while(ledger.hasKey(baseKey+':'+seq)){last=baseKey+':'+seq;seq+=1;}
  // 最新一轮还没核对完就停在那个键上（hasKey 会拦住本轮），核对完才顺延到下一轮
  nextKey=records[last]&&!records[last].confirmed?last:baseKey+':'+seq;
 }
 snapshot.repeat=repeat;
 snapshot.repeatLimit=repeatLimit;
 snapshot.baseKey=baseKey;
 snapshot.nextKey=nextKey;
 // 今日各轮摘要：账本里已有轮次和已核对的伤害，用于日志、预览和上限后的收尾核对。
 const todayRounds=Object.entries(ledger.keyRecords())
  .filter(([key,record])=>isRoundKey(key,baseKey)&&record.details?.kind==='worldBossBatch')
  .map(([key,record])=>({key,round:integer(record.details.round)?record.details.round:roundOf(key,baseKey),
   damage:intOf(record.details.damage),sentAt:intOf(record.details.sentAt),confirmed:!!record.confirmed,
   accepted:!!record.details.dispatchAccepted,known:record.details.damageKnown!==false}))
  .sort((a,b)=>(a.round??0)-(b.round??0));
 snapshot.rounds=todayRounds;
 snapshot.pendingDamage=todayRounds.filter(row=>row.damage===null&&row.known&&row.sentAt!==null&&(row.confirmed||row.accepted)).length;
 if(repeat&&repeatLimit>0&&snapshot.count>=repeatLimit){snapshot.reason||=`今日已派遣 ${snapshot.count} 次，达到设定上限 ${repeatLimit} 次`;snapshot.stopForDay=true;}
 if(!repeat&&snapshot.count>0)snapshot.reason||='今日世界Boss首战已完成派遣';
 if(ledger.hasKey(nextKey))snapshot.reason||=(repeat?'上一次派遣结果待核对，暂不重复派遣':'今日首战已提交，结果待核对，未重复派遣');
 if(!snapshot.reason&&(!integer(snapshot.totalCost)||snapshot.fuel-pendingPetrol(ledger)<snapshot.totalCost)){snapshot.reason='可用汽油不足以派出所选舰队';snapshot.retrySeconds=300;}
 if(!snapshot.reason&&!snapshot.fleets.some(f=>!f.reason))snapshot.reason='没有空闲且符合条件的舰队';
 return snapshot;
}
export async function runWorldBoss(client,config,player,{getSettings,ledger,enabled,report}){
 let label='世界Boss每日首战';
 if(!enabled()||!getSettings().worldBoss.enabled)return;
 const settings=getSettings();
 let state=await readWorldBoss(client,config,player,settings,ledger);
 if(state.repeat)label='世界Boss反复派遣';
 // 反复派遣的每一轮先补上一轮战报：伤害写进账本并报一条战果，旧轮次不会重复上报。
 if(state.repeat||state.rounds.length>1){
  const reconciled=await reconcileRoundDamage(client,ledger,state,report,
   ()=>enabled()&&client.connected!==false&&settings===getSettings());
  if(reconciled.changed)state=await readWorldBoss(client,config,player,getSettings(),ledger);
 }
 reconcileBossFleets(ledger,state.fleets,exactAutomationId(player.worldId));
 const key=state.nextKey||('world-boss:'+exactAutomationId(player.worldId)+':'+day(state.checkedAt));
 const baseKey=state.baseKey||key;
 const round=roundOf(key,baseKey)||1;
 if(state.count>0&&ledger.hasKey(baseKey)&&!ledger.keyRecords()[baseKey].confirmed)ledger.resolveKey(baseKey,true);
 if(state.reason){
  // 等待原因交给日志去重，只在原因变化时记录；达到上限/首领关闭当天也会留下记录。
  report({label,skipped:true,reason:state.reason});
  return state;
 }
 if(ledger.hasKey(key)){report({label:label+' · 第 '+round+' 轮',skipped:true,status:ledger.keyRecords()[key].confirmed?'confirmed':'pending',reason:'本次派遣已提交，等待计数或战报确认，未重复派遣'});return state;}
 const ids=state.selectedFleetIds;
 reserveDispatch(client,'worldBoss',ids);
 let lineupKeys=[],tickets=[],sent=false;
 const connected=()=>client.connected!==false;
 try{
  lineupKeys=await prepareWorldBossLineups(client,config,player,{settings,ledger,fleetIds:ids,enabled:()=>enabled()&&connected()&&settings===getSettings(),report});
  const fresh=await readWorldBoss(client,config,player,getSettings(),ledger,{ignoreLineupKeys:lineupKeys});
  if(!enabled()||settings!==getSettings()||day(now(client))!==day(state.checkedAt))return state;
  if(fresh.reason||fresh.boss.bossId!==state.boss.bossId||fresh.boss.gridIdx!==state.boss.gridIdx||ids.some(id=>!fresh.fleets.some(f=>f.buildingId===id&&!f.reason))){report({label:label+' · 第 '+round+' 轮',skipped:true,reason:fresh.reason||'出征前Boss或舰队状态已变化'});return fresh;}
  const details={bossId:fresh.boss.bossId,grid:fresh.boss.gridIdx,day:day(state.checkedAt),sentAt:fresh.checkedAt,active:true,round,buildingIds:ids};
  const ticket=ledger.reserve({worldBossPetrol:fresh.cost*ids.length},{},{},{uniqueKey:key,details:{...details,kind:'worldBossBatch',buildingIds:ids}});
  tickets.push(ticket);
  const dispatchKeys={};
  for(const id of ids){
   const child=key+':fleet:'+id.replace('远征船','');dispatchKeys[id]=child;
   tickets.push(ledger.reserve({},{},{},{uniqueKey:child,details:{...details,kind:'worldBoss',buildingId:id,batchKey:key}}));
  }
  try{
   const held=ids.map(id=>dispatchReservationReason(client,getSettings(),'worldBoss',id)).find(Boolean);
   if(!enabled()||client.connected===false||settings!==getSettings()||!getSettings().worldBoss.enabled||day(now(client))!==day(state.checkedAt)||held){
    report({label:label+' · 第 '+round+' 轮',skipped:true,reason:held||'发送前账号、设置或日期已变化，出征已取消'});return fresh;
   }
   markWorldBossLineupsDispatched(ledger,lineupKeys,dispatchKeys);
   sent=true;
   await client.request('ChallengeWorldBossRequest',{bossId:fresh.boss.bossId,fleetBuildingIds:ids},'OkResponse');
   for(const child of Object.values(dispatchKeys))ledger.updateKeyDetails(child,{...ledger.keyRecords()[child].details,dispatchAccepted:true});
   const [counter,own]=await Promise.all([read(client,'CounterInfo'),read(client,'MyFleets')]);
   const checkedAt=now(client);
   if(day(checkedAt)===day(fresh.checkedAt))fresh.count=dailyCount(counter.counters,checkedAt);
   const confirmed=fresh.count>0||own.fleets?.some(fleet=>ids.includes(fleet.buildingId)&&([2,3].includes(fleet.state))&&(fleet.targetGridIdx===fresh.boss.gridIdx||fleet.curGridIdx===fresh.boss.gridIdx));
   if(!confirmed)throw Error('本轮请求已发送，但每日计数或舰队目标尚未确认');
   ledger.confirm(ticket);
   try{ledger.updateKeyDetails(key,{...ledger.keyRecords()[key].details,count:fresh.count||null});}catch{/* 记录已释放，计数只影响展示 */}
   reconcileBossFleets(ledger,own.fleets,exactAutomationId(player.worldId));
   report({label:label+' · 第 '+round+' 轮 · '+ids.join('、'),ok:true,status:'confirmed',
    note:'消耗 '+commas(fresh.cost*ids.length)+' 汽油'+(fresh.count?' · 今日第 '+fresh.count+' 次':'')+' · 各队伤害待战报核对'});
  }catch(error){if(error.prompt&&error.request==='ChallengeWorldBossRequest')sent=false;report({label:label+' · '+ids.join('、'),ok:false,status:error.prompt?'rejected':'unknown',error:'第 '+round+' 轮：'+error.message});}
  return fresh;
 }finally{
  try{if(!sent){for(const ticket of tickets)ledger.cancel(ticket);markWorldBossLineupsCancelled(ledger,lineupKeys);await recoverWorldBossLineups(client,player,ledger,{enabled:connected,report});}}
  finally{reserveDispatch(client,'worldBoss',[]);}
 }
}
export async function claimWorldBossDamage(client,config,{player,enabled,ledger,report}){
 const label='世界Boss伤害达标奖励',state=(await read(client,'WorldBossInfo')).info;
 if(!state||!integer(state.bossId)||state.bossId===0){report({label,skipped:true,reason:'当前没有开放的世界Boss'});return;}
 if(!integer(state.bestDamage)||!integer(state.gotRewardLevel))throw Error('世界Boss伤害及已领档位未确认');
 const tiers=seasonRows(config,'WorldBossDamageRewardCfg',player).filter(r=>r.bossId===state.bossId&&r.damage<=state.bestDamage&&r.level>state.gotRewardLevel);
 if(!tiers.length){report({label,skipped:true,reason:'最高伤害 '+state.bestDamage+'，已领至第 '+state.gotRewardLevel+' 档'});return;}
 const target=Math.max(...tiers.map(r=>r.level)),today=day(now(client));
 await claimOnce(client,{ledger,key:'world-boss-damage:'+today+':'+state.bossId+':'+target,title:label,request:'WorldBossGetDamageRewardRequest',enabled:()=>enabled()&&day(now(client))===today,report,verify:async r=>{
  const after=(await read(client,'WorldBossInfo')).info;return r.reward?.asset?.some(a=>Number(a.num)>0)&&after?.bossId===state.bossId&&after.gotRewardLevel>=target;
 }});
}
