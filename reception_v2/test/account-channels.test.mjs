import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadAccountConfig} from '../account-config.mjs';
import {nativeMessageMatchesOutboundIntent} from '../browser.mjs';
import {composeReply} from '../responder.mjs';

const accountId='b'.repeat(24), conversationId='d'.repeat(24);
const lead={kind:'lead',id:'12345',title:'报价单',objectId:'e'.repeat(24)};
const personal={kind:'personal',id:'67890',title:'微信_客服',visibleName:'客服',maskedNumber:'abc****33'};
const facts=JSON.parse(fs.readFileSync(new URL('../config/business-facts.json',import.meta.url)));
test('secondary accounts require isolated directories and an explicit channel',t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'channels-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const load=options=>{
    fs.writeFileSync(path.join(cwd,'test.json'),JSON.stringify({accountId,accountName:'客服',...options}));
    return loadAccountConfig({cwd,env:{XHS_ACCOUNT_CONFIG:'test.json'}});
  };
  assert.throws(()=>load({card:lead}),/isolated/);
  assert.throws(()=>load({channel:'text',runtimeDir:'.runtime'}),/isolated/);
  assert.equal(load({channel:'text',runtimeDir:'.runtime-c'}).card,null);
  const b=load({runtimeDir:'.runtime-b',card:lead,personalCard:personal});
  assert.deepEqual(b.card,lead);
  assert.deepEqual(b.personalCard,personal);
  assert.throws(()=>load({runtimeDir:'.runtime-b',card:{...lead,objectId:''}}));
  assert.throws(()=>load({runtimeDir:'.runtime-b',card:lead,personalCard:{...personal,id:lead.id}}));
});

for (const [card,content] of [
  [lead,{contentType:'LEAD_GENERATION_CARD',cardType:'1',id:lead.id,title:lead.title,objectId:lead.objectId}],
  [personal,{contentType:'COMMERCIAL_BUSINESS_CARD',cardType:'ad_copy_wechat',id:personal.id,name:personal.visibleName}],
]) test(card.kind+' requires exact native asset and type',()=>{
  const matches=body=>nativeMessageMatchesOutboundIntent({
    sixin_message:{id:accountId+'.'+conversationId+'.native',sender_id:accountId,receiver_id:conversationId,
      created_at:100,message_type:'CARD',content:JSON.stringify(body)},
    message_extension:{customer_user_id:conversationId}
  },{kind:'card',accountId,conversationId,payload:{cardTitle:card.title}},90,card);
  assert.equal(matches(content),true);
  for(const field of Object.keys(content)) assert.equal(matches({...content,[field]:'other'}),false,field);
});

for(const channel of ['text','lead','personal']) test(channel+' keeps account language and respects prior contact',()=>{
  const compose=(customerText,opts={})=>composeReply({customerText,channel,conversationId,facts,...opts});
  const reply=compose('美国一件代发怎么报价？');
  assert.doesNotMatch(reply.text,/企微|企业微信/);
  assert.equal(reply.offerCard,false);
  assert.doesNotMatch(reply.text,/报价单|名片|微信|电话|联系的方式|联系方式/);
  assert.match(reply.text,/美国仓/);
  for(const opts of [{contactKnown:true},{sidebarLeadOnly:true},{wecomAdded:true}]){
    const follow=compose('美国仓报价多少？',opts);
    assert.ok(follow.text);
    assert.doesNotMatch(follow.text,/加我|企微|企业微信|留个|留一下|名片|填一下/);
    assert.equal(follow.offerCard,false);
  }
  for(const text of ['个人快递','寻求合作','日本仓报价','别再联系我']){
    const declined=compose(text);
    assert.equal(declined.offerCard,false);
    assert.doesNotMatch(declined.text,/微信|企微|名片|报价单/);
  }
});

test('first login only binds the owner of the selected native conversation',async()=>{
  const {nativeOwner}=await import('../relogin-service.mjs');
  const customer='d'.repeat(24),owner='a'.repeat(24),other='b'.repeat(24);
  const ids=['id_'+owner+'.'+customer+'.first','id_'+customer+'.'+owner+'.second'];
  assert.equal(nativeOwner('Total-'+customer,ids),owner);
  assert.throws(()=>nativeOwner('Total-'+other,ids));
  assert.throws(()=>nativeOwner('Total-'+customer,[...ids,'id_'+other+'.'+customer+'.third']));
  assert.throws(()=>nativeOwner('Total-'+customer,[]));
});

test('only an available enterprise card can be offered, including repeated quote and contact questions',()=>{
  for(const channel of ['wecom','personal','lead','text']){
    for(const wecomCardState of ['unavailable','available','unconfirmed','sent']){
      for(const customerText of ['你好','想了解美国仓价格','怎么联系','微信号多少','给我个电话','一件代发']){
        const req={channel,wecomCardState,customerText,facts,conversationId};
        const first=composeReply(req);
        for(const reply of [first,composeReply({...req,avoidTexts:[first.text]})]){
          assert.doesNotMatch(reply.text,/微信号|电话|留.{0,10}(微信|联系)|个人名片|手机号|报价单/);
          if(channel!=='wecom'||wecomCardState!=='available')assert.equal(reply.offerCard,false);
          if(channel!=='wecom'||['unavailable','unconfirmed'].includes(wecomCardState))
            assert.doesNotMatch(reply.text,/企微|名片/);
        }
      }
    }
  }
  assert.equal(composeReply({customerText:'想了解美国仓价格',facts,conversationId}).offerCard,true);
});

test('declining or reporting an existing connection suppresses cards and repeat invitations',()=>{
  for(const customerText of ["先不要加微信，直接报价","别加微信","不要加我企微","不要发卡片","加微信不方便",
    "我已经加过你们企微了，报价","微信已添加，怎么报价","已加企微了怎么报价？","你们微信我已经加了，还有价格表吗",
    "请问你是机器人吗？我不想加微信",'不方便加企微','不方便加微信，想了解美国仓报价','我加你了，报价','我已经加你了，报价']){
    const reply=composeReply({customerText,conversationId,facts});
    assert.ok(reply.text);
    assert.equal(reply.offerCard,false);
    assert.doesNotMatch(reply.text,/加一下|名片|加我/);
  }
  for(const customerText of ['美国一件代发报价','报价表发一份','加了微信，发个报价表']){
    const reply=composeReply({customerText,conversationId,facts,wecomAdded:true});
    assert.match(reply.text,/报价/);
    assert.equal(reply.offerCard,false);
  }
});

test('a personal card cannot confirm enterprise delivery even if other fields match',()=>{
  const card={id:'333',title:'企微_客服',visibleName:'客服',csaAccountNo:'123',corpName:'公司'};
  const matches=cardType=>nativeMessageMatchesOutboundIntent({
    sixin_message:{id:accountId+'.'+conversationId+'.native',sender_id:accountId,receiver_id:conversationId,
      created_at:100,message_type:'CARD',content:JSON.stringify({contentType:'COMMERCIAL_BUSINESS_CARD',
        cardType,id:card.id,name:card.visibleName,csaAccountNo:card.csaAccountNo,corpName:card.corpName})},
    message_extension:{customer_user_id:conversationId}
  },{kind:'card',accountId,conversationId,payload:{cardTitle:card.title}},90,card);
  assert.equal(matches('ad_wecom_consultation'),true);
  assert.equal(matches('ad_copy_wechat'),false);
  assert.equal(matches('call'),false);
});
