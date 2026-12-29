import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyIntent, composeReply, isRefusal, isIdentityQuestion, validateFacts } from '../responder.mjs';

const facts = {
  approved: true,
  account_name: '运去哪海外仓',
  supported_regions: ['美国', '墨西哥'],
  unsupported_regions: ['日本'],
  service_capabilities: ['海外仓储', '一件代发', '头程运输', '尾程配送', '转运'],
  unsupported_services: ['个人快递', '个人寄件', '个人邮寄', '个人包裹', '个人转运', '个人代购'],
  qualification_fields: ['目的国或仓库', '货品类型', '预计件量', '所需服务'],
};

test('price question sends a direct WeCom invitation', () => {
  const intent = classifyIntent({ customerText: '美国仓报价多少？', facts });
  assert.equal(intent.kind, 'price');
  const reply = composeReply({ customerText: '美国仓报价多少？', facts, conversationId: 'c1' });
  assert.match(reply.text, /美国仓.*企微.*报价/);
  assert.doesNotMatch(reply.text, /确认|核实|帮你问/);
  assert.equal(reply.offerCard, true);
  assert.equal(reply.needsHuman, false);
});

test('unsupported region is declined directly', () => {
  const reply = composeReply({ customerText: '日本仓多少钱，几天能到？', facts, conversationId: 'c2' });
  assert.doesNotMatch(reply.text, /确认|核实|日本有仓|保证.*天|一定可以/);
  assert.match(reply.text, /日本海外仓.*不做|不承接/);
  assert.equal(reply.needsHuman, false);
  assert.equal(reply.offerCard, false);
});

test('short Japan capability question is also declined directly', () => {
  const reply = composeReply({ customerText: '日本的有吗', facts, conversationId: 'c-jp' });
  assert.match(reply.text, /日本海外仓.*不做|不承接/);
  assert.doesNotMatch(reply.text, /确认|核实/);
});

test('direct contact request sends a direct WeCom invitation', () => {
  const intent = classifyIntent({ customerText: '联系我们', facts });
  assert.equal(intent.kind, 'contact');
  const reply = composeReply({ customerText: '联系我们', facts, conversationId: 'contact-request' });
  assert.match(reply.text, /企微.*名片|名片.*企微/);
  assert.doesNotMatch(reply.text, /确认|核实/);
  assert.equal(reply.offerCard, true);
});

test('only a confirmed card gets a reference to the previously sent card', () => {
  const args = { customerText: '联系我们', facts, conversationId: 'contact-with-card' };
  const sent = composeReply({ ...args, wecomCardState: 'sent' });
  assert.match(sent.text, /刚才的企微名片/);
  assert.equal(sent.offerCard, false);
  const unconfirmed = composeReply({ ...args, wecomCardState: 'unconfirmed' });
  assert.doesNotMatch(unconfirmed.text, /刚才|下面|已发|点开/);
  assert.equal(unconfirmed.offerCard, false);
});

test('after adding, only a new request gets a short response without an invitation', () => {
  const args = { facts, conversationId: 'after-added', wecomAdded: true };
  const quote = composeReply({ ...args, customerText: '我加过了，报价' });
  assert.match(quote.text, /已加的企微.*报价/);
  assert.equal(quote.offerCard, false);
  for (const customerText of ['已经加了微信，谢谢', '报价收到了', '我主要做一件代发', '美国仓一件代发我搞定了']) {
    assert.equal(composeReply({ ...args, customerText }).text, '', customerText);
  }
  const refusal = composeReply({ ...args, customerText: '我暂时不需要企微，请别再联系我' });
  assert.equal(refusal.text, '');
  assert.equal(refusal.nextState, 'stopped');
  assert.equal(composeReply({ ...args, customerText: '不用加微信，谢谢，不需要了' }).nextState, 'stopped');
  assert.equal(composeReply({ ...args, customerText: '请不要联系我，我只问了一个报价' }).nextState, 'stopped');
  assert.equal(composeReply({ ...args, wecomAdded: false, customerText: '不用了，谢谢，也不用加微信' }).offerCard, false);
  const clarification = composeReply({ ...args, customerText: '我不是问美国仓，我想问墨西哥仓的价格' });
  assert.doesNotMatch(clarification.text, /美国仓/);
  const disconnected = composeReply({ ...args, customerText: '我后来删了，墨西哥仓怎么报价？' });
  assert.match(disconnected.text, /这里.*墨西哥仓报价/);
  assert.doesNotMatch(disconnected.text, /企微/);
  assert.equal(disconnected.offerCard, false);
});

test('a customer chasing an unanswered support message gets an acknowledgment without another card', () => {
  for (const customerText of ['客服没回我消息', '客服还没有上班吗？', '加了，企业微信客服没有回复']) {
    const reply = composeReply({ customerText, facts, conversationId: 'support-followup' });
    assert.match(reply.text, /久等/);
    assert.doesNotMatch(reply.text, /加我|添加|已经转给|已经联系/);
    assert.equal(reply.offerCard, false);
    assert.equal(reply.needsHuman, true);
  }
});

test('recognized service demand answers briefly and offers the WeCom card', () => {
  const customerText = '美国仓能做一件代发吗？';
  const intent = classifyIntent({ customerText, facts });
  assert.equal(intent.kind, 'service');
  const reply = composeReply({ customerText, facts, conversationId: 'fulfillment' });
  assert.match(reply.text, /美国仓支持一件代发[。！].*企微/);
  assert.doesNotMatch(reply.text, /确认|核实|帮你问/);
  assert.equal(reply.offerCard, true);
});

test('personal purchase and parcel forwarding is declined directly', () => {
  const history=[{text:'我想在一个美国网站买东西但他不寄中国',isCustomerText:true}];
  const intent=classifyIntent({customerText:'你们可以操作吗',facts,history});
  assert.equal(intent.kind,'personal_shipping');
  const reply=composeReply({customerText:'你们可以操作吗',facts,history,conversationId:'personal-forwarding'});
  assert.match(reply.text,/个人快递|个人包裹|个人转运/);
  assert.match(reply.text,/不做/);
  assert.doesNotMatch(reply.text,/加我企微|帮你确认|核实/);
  assert.equal(reply.offerCard,false);
});

test('explicit personal express request is declined', () => {
  for(const text of ['个人快递能做吗','个人包裹寄回中国可以吗','帮我代购再转运到中国']){
    const reply=composeReply({customerText:text,facts,conversationId:'personal-'+text});
    assert.match(reply.text,/个人快递|个人包裹|个人转运/);assert.equal(reply.offerCard,false);
  }
});

test('reply is friendly and asks at most one question', () => {
  const reply = composeReply({ customerText: '你好', facts, conversationId: 'c3' });
  assert.match(reply.text, /^你好|您好/);
  assert.equal((reply.text.match(/[？?]/g) || []).length <= 1, true);
  assert.equal(reply.offerCard, true);
});

test('identity question says smart reception', () => {
  assert.equal(isIdentityQuestion('你是机器人吗？'), true);
  const reply = composeReply({ customerText: '你是机器人吗？', facts, conversationId: 'c4' });
  assert.match(reply.text, /智能接待/);
  assert.doesNotMatch(reply.text, /我是真人/);
});

test('refusal stops acquisition', () => {
  assert.equal(isRefusal('不用了，不要再联系我'), true);
  const reply = composeReply({ customerText: '不用了，不要再联系我', facts, conversationId: 'c5' });
  assert.equal(reply.nextState, 'stopped');
  assert.equal(reply.offerCard, false);
  assert.equal(reply.text, '');
});
test('already-added statements are classified as terminal acquisition success', () => {
  for(const text of ['已加','加了','加过','加过了','已经加过了','已经添加了','加过企微','已加企微','已经添加企业微信','我已经加了','我加了','我已经添加企业微信了','我加上了']) {
    assert.equal(classifyIntent({customerText:text,facts}).kind,'contact_added');
  }
  assert.notEqual(classifyIntent({customerText:'我加了价格',facts}).kind,'contact_added');
});

test('same conversation varies opening without changing facts', () => {
  const a = composeReply({ customerText: '你好', facts, conversationId: 'stable-a' });
  const b = composeReply({ customerText: '你好', facts, conversationId: 'stable-b' });
  assert.notEqual(a.text, b.text);
  assert.equal((a.text.match(/[？?]/g) || []).length <= 1, true);
  assert.equal((b.text.match(/[？?]/g) || []).length <= 1, true);
});

test('unapproved or malformed facts cannot power live replies', () => {
  assert.throws(() => validateFacts({ ...facts, approved: false }), /facts_not_approved/);
  assert.throws(() => validateFacts({ ...facts, supported_regions: '美国' }), /invalid_facts/);
});

test('unknown request sends a direct card instead of asking for confirmation',()=>{
  const reply=composeReply({customerText:'你们能帮我处理墨西哥税务吗',facts,conversationId:'c6'});
  assert.equal(reply.needsHuman,false);assert.equal(reply.nextState,'waiting_contact');
  assert.match(reply.text,/企微/);assert.doesNotMatch(reply.text,/确认|核实|帮你问|能帮您处理/);assert.equal(reply.offerCard,true);
});

test('later turn avoids repeating earlier reply',()=>{
  const first=composeReply({customerText:'你好',facts,conversationId:'same'});
  const second=composeReply({customerText:'你好',facts,conversationId:'same',avoidTexts:[first.text]});
  assert.notEqual(second.text,first.text);assert.equal((second.text.match(/[？?]/g)||[]).length<=1,true);
});
test('declining only WeCom keeps the conversation open without sending a card',()=>{
  for(const text of ['企微不用了，直接电话联系我','不用了发卡片，直接报美国仓价格']){
    const reply=composeReply({customerText:text,facts,conversationId:'fallback'});
    assert.notEqual(reply.nextState,'stopped');assert.notEqual(reply.text,'');assert.equal(reply.offerCard,false);
  }
});
test('approved regions control every reply without hard-coded extras',()=>{
  const onlyUS={...facts,supported_regions:['美国']};
  const greeting=composeReply({customerText:'你好',facts:onlyUS,conversationId:'us-only'});
  assert.match(greeting.text,/美国/);assert.doesNotMatch(greeting.text,/墨西哥/);
  const empty={...facts,supported_regions:[],service_capabilities:[]};
  const open=composeReply({customerText:'你好',facts:empty,conversationId:'empty'});
  assert.doesNotMatch(open.text,/美国|墨西哥/);assert.match(open.text,/服务/);
});

test('peer and resource cooperation is stopped without a WeCom card',()=>{
  const text='你好！方便加个微信交流一下吗，我是做美线尾程提拆派服务，后期有资源可以合作一下❤️';
  const intent=classifyIntent({customerText:text,facts,nickname:'chenyuanqing全美提柜卡派'});
  assert.equal(intent.kind,'peer_cooperation');
  const reply=composeReply({customerText:text,facts,nickname:'chenyuanqing全美提柜卡派',conversationId:'peer'});
  assert.equal(reply.nextState,'stopped');assert.equal(reply.offerCard,false);assert.match(reply.text,/同行|渠道|资源合作/);assert.doesNotMatch(reply.text,/加我企微|客服小姐姐会/);
});

test('named unsupported businesses are rejected before price or service intent',()=>{
  for(const text of ['你们接找货盘吗','个人转运可以做吗','个人快递寄中国','我要自发货','移仓换标能做吗','其他仓退货怎么处理','自发货退件接不接','想和你们合作一下']){
    const intent=classifyIntent({customerText:text,facts});
    assert.ok(['unsupported_business','peer_cooperation'].includes(intent.kind),text);
    const reply=composeReply({customerText:text,facts,conversationId:'blocked-'+text});
    assert.equal(reply.nextState,'stopped');assert.equal(reply.offerCard,false);assert.doesNotMatch(reply.text,/加我企微|客服小姐姐会/);
  }
});

test('genuine logistics demand is not blocked by peer-service words',()=>{
  const text='我有美国尾程派送货，需要一件代发报价';
  assert.equal(classifyIntent({customerText:text,facts,nickname:'美国卖家'}).kind,'price');
  const reply=composeReply({customerText:text,facts,nickname:'美国卖家',conversationId:'real-buyer'});
  assert.equal(reply.offerCard,true);assert.equal(reply.nextState,'waiting_contact');
});

test('natural cooperation and channel requests fail closed before contact or service replies',()=>{
  for(const text of ['有合作机会吗','合作吗','想合作','我是渠道方','同行交流一下','我们做美线卡派，已加微信，后面合作','我是做海外仓服务的，已经加了，想合作一下']){
    const intent=classifyIntent({customerText:text,facts,nickname:'普通客户'});assert.equal(intent.kind,'peer_cooperation',text);
    const reply=composeReply({customerText:text,facts,nickname:'普通客户',conversationId:'natural-peer'});assert.equal(reply.nextState,'stopped');assert.equal(reply.offerCard,false);assert.doesNotMatch(reply.text,/加我企微|客服小姐姐会/);
  }
});

test('real seller introductions containing logistics words remain qualified',()=>{
  for(const text of ['我是做跨境电商的，需要美国尾程派送报价','我是做独立站的，想了解尾程物流和一件代发','我们公司做亚马逊，需要跨境物流海外仓']){
    const intent=classifyIntent({customerText:text,facts,nickname:'跨境卖家'});
    assert.notEqual(intent.kind,'peer_cooperation',text);
    const reply=composeReply({customerText:text,facts,nickname:'跨境卖家',conversationId:'real-'+text});assert.equal(reply.offerCard,true,text);
  }
});

test('obvious Chinese and English peer profile names are detected',async()=>{
  const {isPeerProfile}=await import('../responder.mjs');
  for(const nickname of ['ABC Logistics','Freight Forwarder','Overseas Warehouse','深圳物流公司','美国尾程服务','chenyuanqing全美提柜卡派'])assert.equal(isPeerProfile(nickname),true,nickname);
  for(const nickname of ['跨境卖家','Amazon Seller','DTC品牌','个人用户'])assert.equal(isPeerProfile(nickname),false,nickname);
});

test('night complaint goes to community operations without another invitation',()=>{
  for(const customerText of ['想加个海外仓都没人','你们一直不回复','我都想发小红书避雷了']){
    const r=composeReply({customerText,facts,wecomAdded:true,conversationId:'complaint'});
    assert.equal(r.intent.kind,'support_waiting');
    assert.match(r.text,/上班后.*优先/);
    assert.doesNotMatch(r.text,/明天|马上|加我|销售/);
    assert.equal(r.offerCard,false);
  }
});

test('personal eBay forwarding back to China is declined once without a card',()=>{
 for(const customerText of ['从 eBay 购物后能把包裹寄回国内么','请问 eBay 代收回国支持吗','在 ebay 买了东西，能帮我寄回国内吗']){
   const reply=composeReply({customerText,facts,conversationId:'forwarding',wecomCardState:'unconfirmed',
     avoidTexts:['您可以直接在这里说下具体需求。','在的，您主要想了解哪项海外仓服务？']});
   assert.equal(reply.intent.kind,'personal_shipping');
   assert.equal(reply.offerCard,false);
   assert.match(reply.text,/不接|不做/);
 }
 for(const text of ['美国eBay店铺一件代发','美国eBay客户购物，发往美国','美国eBay卖家想了解海外仓报价']){
   assert.notEqual(classifyIntent({customerText:text,facts}).kind,'personal_shipping');
 }
});

test('forwarding is inbound to China for buyers, with current request or its previous line',()=>{
 const buyer=[{isCustomerText:true,text:'我在 eBay 买了鞋子'}];
 for(const text of ['能帮我寄回国内吗','能转运到中国吗','寄回 中国','寄回到国内','能代收回国吗']){
   assert.equal(classifyIntent({customerText:text,facts,history:[...buyer,{text,isCustomerText:true}]}).kind,'personal_shipping',text);
 }
 for(const text of ['我在eBay买了东西，卖家不直邮中国，可以代收寄回国内吗','我在ebay购物，店铺不发货，可以转寄中国吗']){
   assert.equal(classifyIntent({customerText:text,facts}).kind,'personal_shipping',text);
 }
});
test('commercial orders, other destinations, and stale purchase history stay eligible',()=>{
 for(const text of ['我们是eBay电商，代收客户的订单寄回国内可以吗','我们公司在亚马逊下单采购样品寄回中国','我做eBay店铺，买家下单后统一寄回国内','eBay买家下单，不用寄回中国，只发美国本地','美国eBay购物转寄国外','美国eBay购物转寄国际地址','我是eBay平台卖家，客户购物后批量寄回中国','美国eBay平台购物整柜备货寄回中国','我们是eBay商家，下单后发回国内','我不想在eBay购物寄回中国','美国仓报价']){
   assert.notEqual(classifyIntent({customerText:text,facts}).kind,'personal_shipping',text);
 }
});

test('buyer follow-up honors the preceding seller identity and ignores unrelated history',()=>{
 const seller=[{isCustomerText:true,text:'我是eBay卖家'}];
 assert.notEqual(classifyIntent({customerText:'eBay买家购物后寄回中国',facts,history:seller}).kind,'personal_shipping');
 assert.equal(classifyIntent({customerText:'我在 eBay 买了个杯子想邮回中国',facts}).kind,'personal_shipping');
});
test('consumer purchases need no marketplace name and cannot override a later seller enquiry',()=>{
 for(const text of ['在美国买了双鞋，能帮我寄回中国吗？','美国官网买了个包想寄到国内','我想在美国网站买东西但他不寄中国']){
   const reply=composeReply({customerText:text,facts,conversationId:'buyer'});
   assert.equal(reply.offerCard,false,text);
   assert.match(reply.text,/不做|不接/);
 }
 const old=[{isCustomerText:true,text:'我在美国买了双鞋',platformTimeMs:1000}];
 const current={isCustomerText:true,text:'现在我们公司要用美国仓一件代发',platformTimeMs:900000};
 assert.equal(composeReply({customerText:current.text,history:[...old,current],facts,conversationId:'store'}).offerCard,true);
});

test('returns from another warehouse never receive a contact invite, including questions about price',()=>{
  for(const customerText of ['美国海外仓收非本仓发出的退货吗','退件不是你们仓发出的怎么报价','非你们仓发货的退件可以收吗','别的仓发的退货怎么收费']){
    const intent=classifyIntent({customerText,facts});
    assert.equal(intent.kind,'unsupported_business',customerText);
    const reply=composeReply({customerText,facts,conversationId:'returns'});
    assert.equal(reply.offerCard,false);
    assert.equal(reply.nextState,'stopped');
    assert.doesNotMatch(reply.text,/加我|企微|名片/);
  }
  for(const customerText of ['我在你们仓发的，退货可以重新入库吗','想问海外仓的退货服务','美国仓一件代发报价']){
    assert.notEqual(classifyIntent({customerText,facts}).kind,'unsupported_business',customerText);
  }
});
test('return source is distinct from a destination, a negation, or an explicit correction',()=>{
  const cases=[
    ['不是你们的仓发出的退货怎么收费','',true],
    ['不是由你们仓发的退货怎么收费','',true],
    ['不是在你们仓发的退货可以收吗','',true],
    ['不是你们发货的退件能收吗','',true],
    ['退货是其他的仓库发出的','',true],
    ['不是要退货，是你们仓发的订单','',false],
    ['退货能收吗','不是你们仓发的',true],
    ['非你们仓发货','退货能收吗',true],
    ['非本仓发的。退货怎么收费','',true],
    ['是你们仓发的，不是别的仓发的，退货可以收吗','',false],
    ['你们仓发的退件能转去别的仓吗','',false],
    ['不是别的仓，是你们仓发的退货','',false],
    ['说错了，是你们仓发的退货','非本仓发货',false],
    ['退件寄回你们仓，货是其他仓发的','',true]
  ];
  for(const [customerText,previous,reject] of cases){
    const history=previous?[{text:previous,isCustomerText:true}]:[];
    const reply=composeReply({customerText,facts,history,conversationId:'return-check'});
    assert.equal(reply.intent.kind==='unsupported_business',reject,customerText);
    if(reject) assert.equal(reply.offerCard,false);
  }
});
