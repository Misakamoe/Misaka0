const pinyinCollator = new Intl.Collator('zh-CN');
const MAX_PINYIN_CHAR = '咗';

const SYLLABLE_BOUNDARIES: readonly (readonly [string, string])[] = [
  ['a', '吖'], ['ai', '哎'], ['an', '安'], ['ang', '肮'], ['ao', '凹'],
  ['ba', '丷'], ['bai', '紦'], ['ban', '扳'], ['bang', '邦'], ['bao', '勹'],
  ['bei', '卑'], ['ben', '奔'], ['beng', '伻'], ['bi', '屄'], ['bian', '边'],
  ['biao', '杓'], ['bie', '憋'], ['bin', '邠'], ['bing', '冫'], ['bo', '拨'], ['bu', '卟'],
  ['ca', '擦'], ['cai', '猜'], ['can', '餐'], ['cang', '仓'], ['cao', '操'],
  ['ce', '册'], ['cen', '岑'], ['ceng', '层'], ['cha', '叉'], ['chai', '拆'],
  ['chan', '搀'], ['chang', '昌'], ['chao', '抄'], ['che', '车'], ['chen', '抻'],
  ['cheng', '撑'], ['chi', '吃'], ['chong', '充'], ['chou', '抽'], ['chu', '出'],
  ['chua', '歘'], ['chuai', '揣'], ['chuan', '巛'], ['chuang', '刅'], ['chui', '吹'],
  ['chun', '春'], ['chuo', '戳'], ['ci', '呲'], ['cong', '匆'], ['cou', '凑'],
  ['cu', '粗'], ['cuan', '蹿'], ['cui', '崔'], ['cun', '村'], ['cuo', '搓'],
  ['da', '搭'], ['dai', '呆'], ['dan', '丹'], ['dang', '当'], ['dao', '刀'],
  ['de', '得'], ['den', '扽'], ['deng', '灯'], ['di', '氐'], ['dia', '嗲'],
  ['dian', '颠'], ['diao', '刁'], ['die', '爹'], ['ding', '丁'], ['diu', '丢'],
  ['dong', '东'], ['dou', '都'], ['du', '剢'], ['duan', '端'], ['dui', '堆'],
  ['dun', '吨'], ['duo', '多'],
  ['e', '妸'], ['ei', '诶'], ['en', '恩'], ['eng', '鞥'], ['er', '儿'],
  ['fa', '发'], ['fan', '帆'], ['fang', '匚'], ['fei', '飞'], ['fen', '分'],
  ['feng', '丰'], ['fo', '仏'], ['fou', '否'], ['fu', '夫'],
  ['ga', '嘎'], ['gai', '该'], ['gan', '甘'], ['gang', '冈'], ['gao', '皋'],
  ['ge', '疙'], ['gei', '给'], ['gen', '根'], ['geng', '更'], ['gong', '工'],
  ['gou', '勾'], ['gu', '估'], ['gua', '瓜'], ['guai', '乖'], ['guan', '关'],
  ['guang', '光'], ['gui', '归'], ['gun', '滚'], ['guo', '呙'],
  ['ha', '哈'], ['hai', '嗨'], ['han', '憨'], ['hang', '夯'], ['hao', '蒿'],
  ['he', '呵'], ['hei', '黑'], ['hen', '痕'], ['heng', '亨'], ['hong', '轰'],
  ['hou', '侯'], ['hu', '呼'], ['hua', '花'], ['huai', '怀'], ['huan', '欢'],
  ['huang', '荒'], ['hui', '灰'], ['hun', '昏'], ['huo', '豁'],
  ['ji', '击'], ['jia', '加'], ['jian', '戋'], ['jiang', '江'], ['jiao', '交'],
  ['jie', '阶'], ['jin', '巾'], ['jing', '坕'], ['jiong', '窘'], ['jiu', '纠'],
  ['ju', '凥'], ['juan', '捐'], ['jue', '撅'], ['jun', '军'],
  ['ka', '咖'], ['kai', '开'], ['kan', '刊'], ['kang', '康'], ['kao', '尻'],
  ['ke', '苛'], ['kei', '剋'], ['ken', '肯'], ['keng', '坑'], ['kong', '空'],
  ['kou', '抠'], ['ku', '枯'], ['kua', '夸'], ['kuai', '快'], ['kuan', '宽'],
  ['kuang', '筐'], ['kui', '亏'], ['kun', '坤'], ['kuo', '扩'],
  ['la', '拉'], ['lai', '来'], ['lan', '兰'], ['lang', '郎'], ['lao', '捞'],
  ['le', '勒'], ['lei', '雷'], ['leng', '棱'], ['li', '厘'], ['lia', '俩'],
  ['lian', '连'], ['liang', '良'], ['liao', '撩'], ['lie', '列'], ['lin', '厸'],
  ['ling', '伶'], ['liu', '溜'], ['long', '龙'], ['lou', '剅'], ['lu', '撸'],
  ['lu', '驴'], ['luan', '孪'], ['lue', '掠'], ['lun', '抡'], ['luo', '罗'],
  ['ma', '妈'], ['mai', '埋'], ['man', '蛮'], ['mang', '忙'], ['mao', '猫'],
  ['me', '么'], ['mei', '坆'], ['men', '门'], ['meng', '萌'], ['mi', '咪'],
  ['mian', '宀'], ['miao', '喵'], ['mie', '咩'], ['min', '民'], ['ming', '名'],
  ['miu', '谬'], ['mo', '摸'], ['mou', '谋'], ['mu', '母'],
  ['na', '拿'], ['nai', '乃'], ['nan', '男'], ['nang', '囊'], ['nao', '挠'],
  ['ne', '呢'], ['nei', '内'], ['nen', '嫩'], ['neng', '能'], ['ni', '妮'],
  ['nian', '年'], ['niang', '娘'], ['niao', '鸟'], ['nie', '捏'], ['nin', '您'],
  ['ning', '宁'], ['niu', '妞'], ['nong', '农'], ['nou', '耨'], ['nu', '奴'],
  ['nu', '女'], ['nuan', '暖'], ['nue', '虐'], ['nuo', '挪'],
  ['o', '哦'], ['ou', '讴'],
  ['pa', '趴'], ['pai', '拍'], ['pan', '潘'], ['pang', '乓'], ['pao', '抛'],
  ['pei', '胚'], ['pen', '喷'], ['peng', '烹'], ['pi', '丕'], ['pian', '偏'],
  ['piao', '飘'], ['pie', '瞥'], ['pin', '拼'], ['ping', '乒'], ['po', '坡'],
  ['pou', '剖'], ['pu', '仆'],
  ['qi', '七'], ['qia', '掐'], ['qian', '千'], ['qiang', '枪'], ['qiao', '敲'],
  ['qie', '切'], ['qin', '亲'], ['qing', '靑'], ['qiong', '卭'], ['qiu', '丘'],
  ['qu', '区'], ['quan', '圈'], ['que', '缺'], ['qun', '帬'],
  ['ran', '然'], ['rang', '嚷'], ['rao', '饶'], ['re', '惹'], ['ren', '人'],
  ['reng', '扔'], ['ri', '日'], ['rong', '茙'], ['rou', '柔'], ['ru', '如'],
  ['rua', '挼'], ['ruan', '壖'], ['rui', '锐'], ['run', '壡'], ['ruo', '若'],
  ['sa', '撒'], ['sai', '腮'], ['san', '三'], ['sang', '桑'], ['sao', '骚'],
  ['se', '色'], ['sen', '森'], ['seng', '僧'], ['sha', '杀'], ['shai', '筛'],
  ['shan', '山'], ['shang', '伤'], ['shao', '烧'], ['she', '奢'], ['shei', '谁'],
  ['shen', '申'], ['sheng', '升'], ['shi', '尸'], ['shou', '收'], ['shu', '扌'],
  ['shua', '刷'], ['shuai', '衰'], ['shuan', '闩'], ['shuang', '双'], ['shui', '脽'],
  ['shun', '顺'], ['shuo', '说'], ['si', '厶'], ['song', '松'], ['sou', '搜'],
  ['su', '苏'], ['suan', '酸'], ['sui', '虽'], ['sun', '孙'], ['suo', '缩'],
  ['ta', '他'], ['tai', '胎'], ['tan', '摊'], ['tang', '汤'], ['tao', '涛'],
  ['te', '特'], ['teng', '疼'], ['ti', '梯'], ['tian', '天'], ['tiao', '挑'],
  ['tie', '贴'], ['ting', '厅'], ['tong', '通'], ['tou', '偷'], ['tu', '禿'],
  ['tuan', '湍'], ['tui', '推'], ['tun', '吞'], ['tuo', '拖'],
  ['wa', '挖'], ['wai', '歪'], ['wan', '弯'], ['wang', '汪'], ['wei', '危'],
  ['wen', '温'], ['weng', '翁'], ['wo', '窝'], ['wu', '乌'],
  ['xi', '忚'], ['xia', '瞎'], ['xian', '仙'], ['xiang', '乡'], ['xiao', '宯'],
  ['xie', '些'], ['xin', '心'], ['xing', '星'], ['xiong', '胸'], ['xiu', '休'],
  ['xu', '虚'], ['xuan', '吅'], ['xue', '削'], ['xun', '勋'],
  ['ya', '丫'], ['yan', '烟'], ['yang', '央'], ['yao', '腰'], ['ye', '倻'],
  ['yi', '一'], ['yin', '囙'], ['ying', '应'], ['yo', '哟'], ['yong', '佣'],
  ['you', '优'], ['yu', '紆'], ['yuan', '渊'], ['yue', '曰'], ['yun', '晕'],
  ['za', '匝'], ['zai', '灾'], ['zan', '簪'], ['zang', '脏'], ['zao', '遭'],
  ['ze', '则'], ['zei', '贼'], ['zen', '怎'], ['zeng', '增'], ['zha', '渣'],
  ['zhai', '斋'], ['zhan', '占'], ['zhang', '张'], ['zhao', '钊'], ['zhe', '遮'],
  ['zhen', '栕'], ['zheng', '凧'], ['zhi', '之'], ['zhong', '中'],
  ['zhou', '州'], ['zhu', '朱'], ['zhua', '抓'], ['zhuai', '拽'], ['zhuan', '专'],
  ['zhuang', '妆'], ['zhui', '隹'], ['zhun', '谆'], ['zhuo', '拙'], ['zi', '乲'],
  ['zong', '宗'], ['zou', '赱'], ['zu', '租'], ['zuan', '钻'], ['zui', '嘴'],
  ['zun', '尊'], ['zuo', '昨'],
];

const TOPONYM_OVERRIDES: Readonly<Record<string, string>> = {
  香港: 'hong kong', 澳门: 'macau', 澳門: 'macau',
  台北: 'taipei', 臺北: 'taipei', 台中: 'taichung', 臺中: 'taichung',
  台南: 'tainan', 臺南: 'tainan', 台东: 'taitung', 臺東: 'taitung',
  高雄: 'kaohsiung', 基隆: 'keelung', 新竹: 'hsinchu', 嘉义: 'chiayi', 嘉義: 'chiayi',
  乌鲁木齐: 'urumqi', 烏魯木齊: 'urumqi', 呼和浩特: 'hohhot', 哈尔滨: 'harbin', 哈爾濱: 'harbin',
  拉萨: 'lhasa', 拉薩: 'lhasa', 齐齐哈尔: 'qiqihar', 齊齊哈爾: 'qiqihar',
  鄂尔多斯: 'ordos', 鄂爾多斯: 'ordos', 喀什: 'kashgar', 阿勒泰: 'altay',
  重庆: 'chongqing', 重慶: 'chongqing', 厦门: 'xiamen', 廈門: 'xiamen',
  佛山: 'foshan', 成都: 'chengdu', 昌都: 'changdu', 乐山: 'leshan', 樂山: 'leshan',
  乐清: 'yueqing', 樂清: 'yueqing', 乐亭: 'laoting', 樂亭: 'laoting',
  长乐: 'changle', 長樂: 'changle', 长春: 'changchun', 長春: 'changchun',
  长沙: 'changsha', 長沙: 'changsha', 长治: 'changzhi', 長治: 'changzhi',
  长兴: 'changxing', 長興: 'changxing', 长宁: 'changning', 長寧: 'changning',
  长清: 'changqing', 长寿: 'changshou', 长葛: 'changge', 长垣: 'changyuan',
  长汀: 'changting', 长阳: 'changyang', 长丰: 'changfeng', 长海: 'changhai',
  长泰: 'changtai', 长武: 'changwu', 长子: 'zhangzi', 长白: 'changbai',
  番禺: 'panyu', 蚌埠: 'bengbu', 六安: "lu'an", 六合: 'luhe',
  单县: 'shanxian', 單縣: 'shanxian', 蔚县: 'yuxian', 蔚縣: 'yuxian',
  洪洞: 'hongtong', 铅山: 'yanshan', 鉛山: 'yanshan', 都匀: 'duyun',
  涡阳: 'guoyang', 渦陽: 'guoyang', 天台: 'tiantai', 栖霞: 'qixia',
  浚县: 'xunxian', 泌阳: 'biyang', 大埔: 'dabu', 丽水: 'lishui', 麗水: 'lishui',
  东莞: 'dongguan', 東莞: 'dongguan', 沈阳: 'shenyang', 瀋陽: 'shenyang',
  西藏: 'xizang', 陕西: 'shaanxi', 陝西: 'shaanxi',
};

function charToPinyin(character: string): string {
  if (pinyinCollator.compare(character, SYLLABLE_BOUNDARIES[0]![1]) < 0
    || pinyinCollator.compare(character, MAX_PINYIN_CHAR) > 0) return '';
  let low = 0;
  let high = SYLLABLE_BOUNDARIES.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (pinyinCollator.compare(character, SYLLABLE_BOUNDARIES[mid]![1]) >= 0) low = mid + 1;
    else high = mid - 1;
  }
  return high >= 0 ? SYLLABLE_BOUNDARIES[high]![0] : '';
}

export function hanToPinyin(input: string): string {
  const trimmed = input.normalize('NFKC').trim();
  if (!trimmed) return '';
  const exact = TOPONYM_OVERRIDES[trimmed];
  if (exact) return exact;
  const syllables: string[] = [];
  for (const character of trimmed) {
    if (/\p{Script=Han}/u.test(character)) {
      const syllable = charToPinyin(character);
      if (!syllable) return '';
      syllables.push(syllable);
    } else if (/[a-z0-9]/i.test(character)) {
      syllables.push(character.toLowerCase());
    }
  }
  if (!syllables.length) return '';
  let out = syllables[0]!;
  for (let index = 1; index < syllables.length; index += 1) {
    const part = syllables[index]!;
    out += /^[aoe]/.test(part) ? `'${part}` : part;
  }
  return out;
}
