import {contentHash,normalizeText} from '../../reception_v2/domain.mjs';

// Carry only one-way suppression keys, never a conversation ID, message or login.
export const guardKey=(accountId,uid,hash)=>contentHash(JSON.stringify([accountId,uid,hash]));

export function installGuards(store,account){
  if(!account.guards?.length)return;
  const old=new Set(account.guards);
  const card=store.getConversationCardState.bind(store);
  const create=store.createIntent.bind(store);
  store.getConversationCardState=(id,uid,title)=>{
    const state=card(id,uid,title);
    const hash=contentHash(JSON.stringify({cardTitle:title}));
    return state==='available'&&old.has(guardKey(id,uid,hash))?'unconfirmed':state;
  };
  store.createIntent=input=>{
    const t=store.getTurn(input.turnId);
    const hash=contentHash(input.content==null?JSON.stringify(input.payload||{}):normalizeText(input.content));
    if(old.has(guardKey(t.accountId,t.conversationId,hash)))throw Error('duplicate_outbound_content');
    return create(input);
  };
}
