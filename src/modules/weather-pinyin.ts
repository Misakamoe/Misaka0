import { pinyin } from 'pinyin-pro';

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

export function hanToPinyin(input: string): string {
  const trimmed = input.normalize('NFKC').trim();
  if (!trimmed) return '';
  const exact = TOPONYM_OVERRIDES[trimmed];
  if (exact) return exact;
  const raw = pinyin(trimmed, { toneType: 'none', type: 'array', nonZh: 'consecutive' });
  const syllables: string[] = [];
  for (const token of raw) {
    const normalized = token.replaceAll('ü', 'u').replaceAll('v', 'u').toLowerCase();
    if (/^[a-z0-9]+$/.test(normalized)) {
      syllables.push(normalized);
    } else if (/\p{Script=Han}/u.test(token)) {
      return '';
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
