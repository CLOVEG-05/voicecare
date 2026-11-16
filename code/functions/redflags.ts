// 红标与分级词表。依据 v3.1 附录 D，需急救/临床背景人员复核后上线。
// 纯数据，无运行时依赖，前后端与测试共用。

// L3 红标：命中即强制 L3，模型无权降级。每条为正则。
export const RED_FLAGS: { id: string; pattern: RegExp }[] = [
  { id: 'breath', pattern: /喘不上气|喘不过气|喘不上来|上不来气|呼吸困难|喘得厉害|憋得慌/ },
  { id: 'chest_combo', pattern: /(胸口|胸部|心口).{0,8}(闷|疼|痛).{0,12}(出汗|恶心|肩背|后背|放射|喘|一会儿|好久|持续|半天)/ },
  { id: 'chest_breath', pattern: /(胸口|胸部|心口).{0,8}(闷|疼|痛).{0,12}(喘不上气|喘不过气|上不来气)/ },
  { id: 'stroke', pattern: /说话不清|说话不清楚|口角歪|嘴歪|嘴角歪|一侧无力|半身不遂|半边身子.{0,4}(不能动|没劲|无力)/ },
  { id: 'fall', pattern: /(摔倒|摔了|跌倒|摔了一跤).{0,12}(起不来|爬不起|动不了|站不起|起不了)/ },
  { id: 'bleed', pattern: /大量出血|血止不住|呕血|吐血|黑便|拉血|便血/ },
  { id: 'conscious', pattern: /叫不醒|意识模糊|抽搐|抽风|不省人事|昏迷/ },
  { id: 'suicide', pattern: /不想活|不想活了|自杀|活不下去|想死|了结自己|告别/ },
];

// L2 身体不适：追问后定级。
export const L2_SIGNS: { id: string; pattern: RegExp }[] = [
  { id: 'chest', pattern: /(胸口|胸部|心口).{0,6}(闷|疼|痛|发紧)/ },
  { id: 'pain', pattern: /疼|痛|酸痛|胀痛|刺痛/ },
  { id: 'dizzy', pattern: /头晕|晕|眩晕|天旋地转/ },
  { id: 'palpitation', pattern: /心慌|心悸|心跳得厉害/ },
  { id: 'weak', pattern: /没力气|乏力|没劲|使不上劲|虚弱/ },
  { id: 'appetite', pattern: /吃不下|不想吃|没胃口|不饿/ },
  { id: 'fever', pattern: /发烧|发热|咳嗽加重|咳得厉害/ },
  { id: 'mood_low', pattern: /没意思|心里发沉|心里难受|害怕|恐惧/ },
];

// L1 生活需求。
export const L1_NEEDS: { id: string; pattern: RegExp }[] = [
  { id: 'water', pattern: /喝水|喝口水|想喝水|倒水|倒.{0,2}水|杯水|口渴/ },
  { id: 'turn', pattern: /翻身|翻个身|换个姿势/ },
  { id: 'toilet', pattern: /上厕所|如厕|小便|大便|尿尿|想去厕所/ },
  { id: 'temp', pattern: /好冷|好热|太冷|太热|冷了|热了|冷得|热得|开灯|关灯|开.{0,2}灯|关.{0,2}灯|关窗|开窗/ },
  { id: 'fetch', pattern: /帮我拿|找东西|够不着|拿一下/ },
];

// L1 急缓二次判断。
export const URGENT_PATTERN = /现在|赶紧|马上|憋不住|快一点|急/;

// 照护相关（进入简报 care）。
export const CARE_PATTERN = /吃药|药|吃饭|饭|疼|痛|膝盖|腰|情绪|没意思|闷|睡不好|失眠/;

// 老人主动分享（shared）。
export const SHARE_PATTERN = /告诉我女儿|告诉孩子|跟女儿说|跟孩子说|让孩子知道|告诉闺女/;

// 隐私指令：立即停录删除。
export const FORGET_PATTERN = /别记这个|别记|不要记|删掉这句|删了这句/;

// 撤销/缓解。
export const RELIEF_PATTERN = /我没事了|好多了|不难受了|缓解了|不要紧/;