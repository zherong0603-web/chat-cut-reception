import crypto from 'node:crypto';
import { ConversationState, normalizeText } from './domain.mjs';

const regionWords = ['美国', '墨西哥', '日本', '英国', '德国', '法国', '加拿大', '澳大利亚', '欧洲'];
const refusalPattern = /(?:不用了|不需要(?:了)?|没(?:有)?需求|不感兴趣|不要再联系|别再联系|别发消息|别烦我|停止联系)/;
const declinesWeCom = /(?:企微|微信|卡片|名片).{0,12}(?:不用|不需要|不想|不方便|不要|别加|别发)|(?:不用|不要|不需要|不想|不方便|不加|不发|别加|别发).{0,12}(?:企微|微信|卡片|名片)/;
const wecomNotConnected = /加错|(?:后来|已经|已)\s*删(?:了|掉)|没(?:有)?\s*(?:加|添加)\s*(?:上|成功|到|企微|微信|企业微信)/;
const identityPattern = /(?:你是|这是|是不是).{0,8}(?:机器人|真人|人工|AI)|(?:机器人|真人|人工|AI).{0,8}(?:吗|么|？|\?)/i;
const pricePattern = /(?:报(?:个|一下)?价|价格|价目表|费用|多少钱|收费|运费|价钱)/;
const contactPattern = /(?:电话|手机号|微信|vx|wechat|联系方式|联系我们|联系我|怎么联系)/i;
const capabilityPattern = /(?:能不能|支持|可以|有.{0,6}仓|做不做|承接)/;
const contactAddedPattern = /^(?:我(?:已(?:经)?|刚)?(?:加你们?了|加了你们?)|(?:我\s*)?(?:(?:已经|已|刚)\s*(?:加上|加过|加了|加|添加)|加过|加上了|加了|添加了)\s*(?:企微|企业微信|微信)?\s*了?)$/;
const addedPrefix = /^(?:(?:你们?的?)?(?:企微|企业微信|微信)我?(?:已(?:经)?|刚)?(?:添加|加上|加过|加了)了?|我?(?:已经|已|刚)?(?:加过|添加了?|加上了?|加了|加)你们?(?:的)?(?:企微|企业微信|微信)了?|我?(?:已经|已|刚)(?:加过|添加|加上|加)(?:企微|企业微信|微信)了?)(?=$|怎么|如何|报价|还有|请问|想问|想了解|能否|麻烦|可以|发个)/;
const addedClause = part => contactAddedPattern.test(part) || addedPrefix.test(part);
const contactClauses = text => String(text || '').split(/[\n，。！；,.!;]/).map(part => part.trim()).filter(Boolean);
const supportWaitingPattern = /(?:想加.{0,10}没人|没人(?:理|回|接待)|(?:发小红书|小红书上)避雷)|(?:客服|企微|企业微信|你们).{0,8}(?:还没|没有|没|未|不).{0,4}(?:回复|回我)|^(?:(?:你们?|客服)(?:都|还)?)?(?:还)?没(?:有)?上班(?:吗|么)?(?:还)?[吗么？?。！!\s]*$/;

function customerContext(customerText, history) {
  const values=[String(customerText||'').trim()];
  for(const message of history||[]){if(message?.isCustomerText===true&&typeof message.text==='string')values.push(message.text.trim());}
  return [...new Set(values.filter(Boolean))].join('\n');
}

function shoppingIntent(text, facts, history) {
  const context=customerContext(text,history);
  if((facts.unsupported_services||[]).some(value=>context.includes(value)))return 'personal_shipping';
  if (/(?:个人|私人).{0,8}(?:快递|寄件|邮寄|包裹|转运|代购)/.test(context) ||
      /代购.{0,20}(?:转运|寄|发|邮寄)/.test(context)) return 'personal_shipping';
  const last=text.trim();
  const lines=last.split('\n');
  const customer=(history||[]).filter(m=>m?.isCustomerText && m.text?.trim());
  const latest=customer.at(-1)?.platformTimeMs;
  const previous=customer.filter(m=>!lines.includes(m.text.trim()) &&
    (!Number.isFinite(latest)||!Number.isFinite(m.platformTimeMs)||latest-m.platformTimeMs<=300000))
    .slice(-2).map(m=>m.text.trim()).join('\n');
  const shipping = /(?:寄|邮|转寄|转运|发|代收|送)\s*(?:(?:回到?|到|往|至)?\s*(?:中国|国内)|回国(?!外|际|内|家))/;
  const shopping = value => /ebay|亚马逊|amazon|海淘|网购|购物|官网|网站|电商|平台|美国|国外|海外/i.test(value)
    && /购物|下单|买|代收|海淘|网购/.test(value);
  const adjacent = previous + '\n' + last;
  if (/(?:不想|无需|不用|不要|不需要|不必|不打算|不考虑).{0,8}(?:寄|邮|运|送|发|代收)/.test(last))return null;
  const commercialOrder = /整柜|备货|一件代发|批量|退货|退件|仓库地址|买家下单|批发|统一寄回|采购|客户的?订单|店铺订单/;
  const seller = /我们公司|我司|本公司|(?:我是|我们是|从事|经营|开|做|我的).{0,12}(?:卖家|商家|电商|店铺|店主)|(?:平台|ebay|亚马逊|跨境|电商)\s*(?:卖家|商家|店主)/i;
  if (commercialOrder.test(adjacent) || seller.test(adjacent))return null;
  if (shipping.test(last) && shopping(adjacent))return 'personal_shipping';
  if (/不寄(?:到)?(?:中国|国内)/.test(previous) && /(?:可以|能).{0,8}(?:操作|处理|寄)/.test(last))
    return 'personal_shipping';
  if (shopping(adjacent) && /买了|想买|我.{0,12}买|海淘|网购|不直邮/.test(adjacent) &&
      !/美国本地|寄国外|寄国际/.test(last))return 'buyer_pending';
  return null;
}

const peerProfilePattern = /(?:全美.{0,8}提柜.{0,8}卡派|提柜.{0,8}卡派|尾程.{0,8}提拆派|尾程服务|货代|国际物流|跨境物流|海外仓服务|海外仓|供应链管理|供应链公司|物流公司|logistics|freight\s*forward(?:er|ing)|overseas\s*warehouse|supply\s*chain)/i;
const peerProviderPattern = /(?:我是|我们是|我司|我们公司)(?:做|提供|主营)[^，。；,;\n]{0,28}(?:货代|国际物流|跨境物流|海外仓服务|供应链|物流服务|尾程提拆派|尾程派送服务|卡派服务|清关服务)/i;
const peerCooperationPattern = /合作|渠道方|渠道合作|找渠道|渠道资源|代理合作|资源对接|同行(?:交流|合作|资源)?/i;
const unsupportedBusinessPattern = /(?:找货盘|货盘资源|要货盘|同行货盘)|(?:个人|私人).{0,8}(?:转运|快递|寄件|邮寄|包裹)|自发货(?:退件)?|移仓.{0,8}换标|换标/i;

export function isPeerProfile(nickname){return peerProfilePattern.test(String(nickname||''));}
export function isPeerCooperation(text,nickname=''){const value=String(text||'');return peerCooperationPattern.test(value)||peerProviderPattern.test(value)||(isPeerProfile(nickname)&&Boolean(value.trim()));}
// Use the last explicit shipping origin, not the destination of a return.
export function returnOrigin(text,history=[]){
  const messages=(history||[]).filter(m=>m?.isCustomerText&&m.text?.trim()&&m.text.trim()!==text.trim())
    .slice(-3).map(m=>m.text);
  const context=[...messages,text].join('\n').replace(/\s+/g,'');
  if(!/退货|退件/.test(context))return null;
  const sources=/(?:(?:并?不是|并?非|不)(?:由|从|在|经)?|不属于)?(?:(?:你们的?|本|贵|你|别的|其他的?|其它的?|另一家|别家)(?:海外)?仓(?:库)?|你们(?=发出|发货|发的|寄出|寄的|出库))(?:发出|发货|发的|发走|寄出|寄的|出库)?/g;
  let origin=null;
  for(const match of context.matchAll(sources)){
    const phrase=match[0], before=context.slice(0,match.index);
    if(/(?:转|寄|送|退|发|运|调|回)(?:回|往|去|到|至|给)$/.test(before))continue;
    if(!/退货|退件/.test(context.slice(Math.max(0,match.index-22),match.index+phrase.length+22)))continue;
    const other=/别的|其他|其它|另一家|别家/.test(phrase);
    const negative=/^(?:并?不|并?非)/.test(phrase);
    if(other&&negative)continue;
    if(!other&&!negative&&!/发出|发货|发的|发走|寄出|寄的|出库/.test(phrase))continue;
    origin=other||negative?'outside':'own';
  }
  return origin;
}
export function isUnsupportedBusiness(text){
  const value=String(text||'');
  return unsupportedBusinessPattern.test(value)||returnOrigin(value)==='outside';
}

export function validateFacts(facts) {
  if (!facts || typeof facts !== 'object') throw new Error('invalid_facts');
  if (facts.approved !== true) throw new Error('facts_not_approved');
  if (typeof facts.account_name !== 'string' || !facts.account_name.trim()) throw new Error('invalid_facts');
  for (const key of ['supported_regions', 'unsupported_regions', 'service_capabilities', 'unsupported_services', 'qualification_fields']) {
    if (!Array.isArray(facts[key]) || facts[key].some(value => typeof value !== 'string' || !value.trim())) throw new Error('invalid_facts');
  }
  if(facts.unsupported_business_types!==undefined&&(!Array.isArray(facts.unsupported_business_types)||facts.unsupported_business_types.some(value=>typeof value!=='string'||!value.trim())))throw new Error('invalid_facts');
  return facts;
}

export function isRefusal(text) {
  const value=String(text || '');
  if (/(?:(?:不要|别)(?:再)?联系|(?:不要|别)(?:再)?发(?:消息|了)|别烦我|停止联系)/.test(value)) return true;
  return contactClauses(value).some(part => refusalPattern.test(part) && !declinesWeCom.test(part));
}
export function isIdentityQuestion(text) { return identityPattern.test(String(text || '')); }
export function isContactAdded(text) {
  const value = String(text || '');
  if (wecomNotConnected.test(value)) return false;
  return contactClauses(value).some(addedClause);
}

export function classifyIntent({ customerText, facts, history = [], nickname = '' }) {
  const text = String(customerText || '');
  const context=customerContext(text,history);
  if (isRefusal(text)) return { kind: 'refusal', confidence: 1 };
  if (isPeerCooperation(context,nickname)) return { kind: 'peer_cooperation', confidence: 1 };
  if (unsupportedBusinessPattern.test(context)||returnOrigin(text,history)==='outside') return { kind: 'unsupported_business', confidence: 1 };
  if (text.split('\n').some(line => supportWaitingPattern.test(line.trim()))) return { kind: 'support_waiting', confidence: 1 };
  if (isContactAdded(text)) return { kind: 'contact_added', confidence: 1 };
  const buyer=shoppingIntent(text,facts,history);
  if (buyer) return {kind:buyer,confidence:1};
  if (isIdentityQuestion(text)) return { kind: 'identity', confidence: 1 };
  if (pricePattern.test(text)) return { kind: 'price', confidence: 0.95 };
  if (contactPattern.test(text)) return { kind: 'contact', confidence: 0.9 };
  if (approvedServiceInText(text, facts)) return { kind: 'service', confidence: 0.9 };
  if (capabilityPattern.test(text)) return { kind: 'capability', confidence: 0.8 };
  if (!text || /^(?:你好|您好|在吗|hi|hello|\s)+[!！。,.，～~]*$/i.test(text)) return { kind: 'greeting', confidence: 0.95 };
  return { kind: 'other', confidence: 0.4 };
}

function stableIndex(value, length) {
  return crypto.createHash('sha256').update(String(value)).digest()[0] % length;
}

function approvedRegionInText(text, facts) {
  const mentioned = regionWords.filter(region => text.includes(region));
  if (mentioned.length !== 1) return null;
  return facts.supported_regions.find(region => region.includes(mentioned[0])) || null;
}

function unsupportedRegionInText(text, facts) {
  return (facts.unsupported_regions || []).find(region => text.includes(region)) || null;
}

function approvedServiceInText(text, facts) {
  const aliases = { 头程运输: '头程', 海外仓储: '仓储', 尾程配送: '尾程' };
  return facts.service_capabilities.find(service => text.includes(service) ||
    (aliases[service] && text.includes(aliases[service]))) || null;
}

function requestAfterAdding(text) {
  return contactClauses(text).map(part => contactAddedPattern.test(part) ? '' : part.replace(addedPrefix, '')).filter(Boolean).join('，');
}

export function composeReply({ customerText, facts, conversationId, avoidTexts = [], history = [], nickname = '', wecomAdded = false, wecomCardState = 'available',
  channel = 'wecom', contactKnown = false, sidebarLeadOnly = false }) {
  validateFacts(facts);
  const original = String(customerText || '').trim();
  const alreadyMentioned = isContactAdded(original);
  const remaining = alreadyMentioned ? requestAfterAdding(original) : original;
  if (alreadyMentioned && remaining) wecomAdded = true;
  const text = wecomAdded ? remaining : original;
  const intent = classifyIntent({ customerText: text, facts, history, nickname });
  if (intent.kind === 'refusal') return { text: '', nextState: ConversationState.STOPPED, needsHuman: false, offerCard: false, intent };
  if (intent.kind === 'contact_added') return { text: '收到啦，有新问题也可以直接在这里问。',
    nextState: ConversationState.CONTACT_OBTAINED, needsHuman: false, offerCard: false, intent };
  if (intent.kind === 'peer_cooperation') return {
    text: '抱歉，同行、渠道、代理和资源合作我们都不接，感谢理解。', nextState: ConversationState.STOPPED, needsHuman: false, offerCard: false, intent,
  };
  if (intent.kind === 'unsupported_business') return {
    text: '抱歉，找货盘、个人转运/快递、自发货、移仓换标、其他仓退货及自发货退件我们都不接，感谢理解。', nextState: ConversationState.STOPPED, needsHuman: false, offerCard: false, intent,
  };
  if (intent.kind === 'buyer_pending') {
    const clarify='您是自己网购转寄，还是店铺备货发货呢？';
    return {text:avoidTexts.includes(clarify)?'':clarify, nextState:ConversationState.CHATTING,
      needsHuman:false, offerCard:false, intent};
  }
  if (intent.kind === 'personal_shipping') return {
    text: '抱歉，我们不做个人快递和个人转运。',
    nextState: ConversationState.STOPPED, needsHuman: false, offerCard: false, intent,
  };
  if (intent.kind === 'support_waiting') return {
    text: '很抱歉让您久等了，现在是夜间值班。客服上班后会优先跟进您的问题。',
    nextState: ConversationState.NEEDS_HUMAN, needsHuman: true, offerCard: false, intent,
  };

  const unsupportedRegion = unsupportedRegionInText(text, facts);
  if (unsupportedRegion) return {
    text: `${unsupportedRegion}海外仓我们目前不做，主要承接${facts.supported_regions.join('、')}方向。`,
    nextState: ConversationState.CHATTING, needsHuman: false, offerCard: false, intent,
  };

  const avoided=new Set(avoidTexts.map(normalizeText));
  const locationQuestion=/在哪|地址|仓库位置|哪(?:个|些)?城市|仓点/.test(text);
  const unique=(...choices)=>{
    if(locationQuestion)choices.push('您想了解哪个国家的仓库位置？');
    if (/[?？]|请问|能否|如何|多少|怎么|哪里|吗$/.test(text))
      choices.push('您主要想了解仓储、配送，还是一件代发呢？');
    // If all safe replies were used, retain the existing duplicate hold.
    return choices.find(choice=>!avoided.has(normalizeText(choice))) ?? choices[0];
  };
  const offerCard = !declinesWeCom.test(original) && channel === 'wecom' && !contactKnown && !sidebarLeadOnly && !wecomAdded && wecomCardState === 'available';
  if (intent.kind === 'identity') return {
    text: unique('我是这边的智能接待，先帮您了解需求，复杂情况会交给同事继续跟您确认。','我是这边的智能接待，有复杂问题会转给同事继续跟进。'),
    nextState: ConversationState.CHATTING, needsHuman: false, offerCard, intent,
  };

  const region = approvedRegionInText(text, facts);
  const service = approvedServiceInText(text, facts);
  const unknownRegion = regionWords.some(word => text.includes(word) && !facts.supported_regions.some(value => value.includes(word)));
  const warehouse = region ? `${region}仓` : '海外仓';
  const topic = intent.kind === 'price' ? `${warehouse}${service || ''}报价` :
    service ? `${region ? warehouse : ''}${service}` : region ? `${region}海外仓` : '';
  if (contactClauses(text).some(part => declinesWeCom.test(part)) || (wecomAdded && wecomNotConnected.test(text))) return {
    text: topic ? `可以先在这里谈${topic}，您把具体需求发过来就行。` : '可以先在这里聊，您把想了解的业务发过来就行。',
    nextState: wecomAdded ? ConversationState.CONTACT_OBTAINED : ConversationState.CHATTING, needsHuman: false, offerCard: false, intent,
  };
  const knownService = service && !unknownRegion && ['service', 'capability'].includes(intent.kind);
  if ((channel !== 'wecom' && wecomAdded) || (!wecomAdded && (contactKnown || sidebarLeadOnly))) {
    const answered = /^(?:好|好的|谢谢|收到|嗯)[！!。～~]*$/.test(text);
    const serviceReply = intent.kind === 'price'
      ? unique(`${warehouse}报价要看具体服务，您主要想了解仓储费还是一件代发的费用？`, '您可以直接在这里说下货品和大概件量，方便核价。')
      : knownService ? `${region ? warehouse : '我们'}支持${service}，您可以在这里接着问。`
      : unique('在的，您想了解哪项海外仓服务？', '可以直接在这里聊，您主要想了解哪个国家的仓库？');
    return {text:answered || !text ? '' : serviceReply, offerCard:false, needsHuman:false, intent,
      nextState:sidebarLeadOnly && !contactKnown && !wecomAdded ? ConversationState.CHATTING : ConversationState.CONTACT_OBTAINED};
  }
  if (wecomAdded) {
    const question = intent.kind !== 'greeting' && !/^(?:收到|好的|谢谢|嗯|好)(?:啦|了|的|呀|哦|[吗么])?[？?]*$/.test(text) &&
      /[？?]|什么|如何|怎么|哪里|在哪|多久|几天|多少|能不能|是否|[吗么](?:$|[，。])/.test(original);
    const asksForHelp = /想(?:了解|咨询|问|做)|需要|请问|请发|求(?:个|份)?报价|报个价|发一下/.test(text);
    const terseRequest = /^(?:(?:美国仓|墨西哥仓|海外仓)?(?:报价|价格|价目表|运费|一件代发|头程|仓储)|联系我们|联系我|联系方式)$/.test(text);
    const quoteRequest = intent.kind === 'price' && !/(?:收到|明白|不用|已知|搞定|了解了|不用报|报过了|谢谢)/.test(text);
    const needsAnswer = question || asksForHelp || terseRequest || quoteRequest;
    return {
      text: !needsAnswer ? '' : topic
        ? unique(`可以呀，您在已加的企微里发一句「${topic}」，方便顾问接着跟您聊。`, `您可以在企微里直接提「${topic}」，顾问会接着和您对接。`)
        : unique('我在的，您可以把刚才的问题发给已加的企微顾问，方便接着聊。', '您直接在刚加的企微里留言就行，顾问会接着和您对接。'),
      nextState: ConversationState.CONTACT_OBTAINED, needsHuman: false, offerCard: false, intent,
    };
  }

  if (intent.kind === 'greeting') {
    const regions=facts.supported_regions;
    const variants=regions.length>=2 ? [
      `你好呀，想了解${regions[0]}仓还是${regions[1]}仓？`,
      `您好，主要想了解${regions[0]}还是${regions[1]}方向的海外仓？`,
      '在的，您主要想了解哪个国家的仓库和服务？',
    ] : regions.length===1 ? [
      `你好呀，想了解${regions[0]}方向的海外仓吗？`,
      `您好，您主要想了解${regions[0]}仓的哪项服务？`,
    ] : ['你好，您主要想了解海外仓的哪项服务？','在的，您这次想了解哪项海外仓服务？'];
    const available=variants.filter(value=>!avoidTexts.includes(value));
    return { text: available[stableIndex(conversationId, available.length)] || '在的，您这次主要想了解哪项海外仓服务？', nextState: ConversationState.CHATTING,
      needsHuman: false, offerCard, intent };
  }

  if (locationQuestion && intent.kind!=='price' && !['available','sent'].includes(wecomCardState))
    return {text:unique('您想了解哪个城市的仓库？','方便说下目的地吗？这样可以确认附近的仓点。'),
      offerCard:false,nextState:ConversationState.CHATTING,needsHuman:false,intent};
  const opening = intent.kind === 'price' && region ? `${warehouse}的费用要看您需要哪项服务。` :
    knownService ? `${region ? warehouse : '我们'}支持${service}。` :
    region && !unknownRegion && /有.{0,6}仓|海外仓|也有仓/.test(text) && intent.kind !== 'price' ? `有的，我们也做${region}海外仓。` : '';
  if (channel !== 'wecom' || !['available','sent'].includes(wecomCardState)) {
    const answer = intent.kind === 'price'
      ? unique(`${warehouse}报价要看具体服务，您想了解仓储费还是一件代发的费用？`,
          `您可以在这里说下货品和大概件量，方便核算${warehouse}费用。`)
      : unique(opening + '您可以直接在这里说下具体需求。', '在的，您主要想了解哪项海外仓服务？');
    return {text:answer,nextState:ConversationState.CHATTING,needsHuman:false,offerCard:false,intent};
  }
  const invitation = wecomCardState === 'sent' ? [
    `您点刚才的企微名片就能联系到我们${topic ? `，跟顾问说想了解${topic}` : ''}。`,
    topic ? `刚才的企微名片可以直接联系顾问，发一句「${topic}」就行。` : '我在的，用前面那张企微名片就能联系到我们，没找到的话跟我说一声。',
  ] : [
    `看到企微名片可以点开加一下${topic ? `，跟顾问说想了解${topic}` : '，就能联系到我们'}。`,
    topic ? `您可以加一下企微，看到名片就能直接联系顾问聊「${topic}」。` : '可以呀，看到企微名片点开就行，想了解的业务直接发给顾问。',
  ];
  return {text:unique(opening+invitation[0],opening+invitation[1]),nextState:ConversationState.WAITING_CONTACT,needsHuman:false,offerCard,intent};
}
