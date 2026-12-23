import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderError, type ProviderJson } from '../src/modules/provider-http.js';
import { isWeatherIntent, parseWeatherIntent, WeatherService, WEATHER_MAX_TASKS } from '../src/modules/weather.js';
import { hanToPinyin } from '../src/modules/weather-pinyin.js';
import { coreFixture, invocation } from './support/core.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const location = { id: 'qweather:haidian', name: '海淀', label: '中国 / 北京市 / 北京 / 海淀', latitude: 39.96, longitude: 116.30, country: '中国', timezone: 'Asia/Shanghai' };
const current = { currentTime: '2026-11-10T02:00:00Z', condition: { code: 100, text: '晴' }, temperature: { value: 0 }, feelsLike: { value: -1 }, humidity: 0.5, wind: { speed: { value: 2 } }, precipitation: { amount: { value: 0 } } };
async function fixture() {
  const json = vi.fn<ProviderJson>(async url => url.pathname.includes('/geo/')
    ? { code: '200', location: [{ id: 'haidian', name: '海淀', adm1: '北京市', adm2: '北京', country: '中国', lat: '39.96', lon: '116.30', tz: 'Asia/Shanghai' }] }
    : url.pathname.includes('/daily/') ? { days: [{ forecastStartTime: '2026-11-09T16:00:00Z', temperatureMin: { value: -3 }, temperatureMax: { value: 8 }, daytime: { condition: { code: 305, text: '雨' }, precipitation: { amount: { value: 2 }, probability: 0.25 } } }] }
      : current);
  const options = { json, qweatherHost: 'test.qweatherapi.com', qweatherKey: 'TEST_ONLY_WEATHER_SECRET', openWeatherKey: 'TEST_ONLY_OWM_SECRET' };
  const f = await coreFixture({ weather: options }); cleanup.push(f.close);
  return { ...f, json, options };
}
describe('weather service and location privacy', () => {
  it.each(['北京市海淀区', '北京海淀区', '北京 海淀区'])('uses district and parent filters for %s without falling back to the city centre', async query => {
    const f = await fixture();
    expect(await f.weather.search({ query }, 'zh-CN', new AbortController().signal)).toMatchObject({ locations: [location] });
    expect(f.json.mock.calls[0]![0].searchParams.get('location')).toBe('海淀区');
    expect(f.json.mock.calls[0]![0].searchParams.get('adm')).toMatch(/北京/);
    expect(f.json.mock.calls[0]![2]).toEqual({ 'X-QW-Api-Key': 'TEST_ONLY_WEATHER_SECRET' });
    expect(f.json.mock.calls[0]![0].href).not.toContain('SECRET');
  });
  it('uses rounded latitude/longitude in the correct provider order without saving a default', async () => {
    const f = await fixture();
    const result = await f.weather.search({ latitude: 39.961234, longitude: 116.301234 }, 'en', new AbortController().signal);
    expect(result.locations[0]).toMatchObject({ latitude: 39.96, longitude: 116.30 });
    expect(f.json.mock.calls[0]![0].searchParams.get('location')).toBe('116.3,39.96');
    const weather = await f.weather.query({ location, mode: 'current', days: 3 }, 'zh-CN', new AbortController().signal);
    expect(weather).toMatchObject({ temperature: 0, humidity: 50, windKph: 7.2, precipitation: 0, provider: 'qweather', code: 100, observedAt: '2026-11-10T02:00:00.000Z' });
    expect(f.json.mock.calls[1]![0].pathname).toContain('/39.96/116.30');
    expect(f.weather.getDefault(10)).toEqual({ revision: 0, location: null });
  });
  it('parses daily forecast dates in the selected location timezone', async () => {
    const f = await fixture();
    expect(await f.weather.query({ location, mode: 'forecast', days: 3 }, 'en', new AbortController().signal)).toMatchObject({ days: [{ date: '2026-11-10', min: -3, max: 8, description: '雨', code: 305, probability: 25 }] });
  });
  it('only persists an explicit default, keeps it private and rejects stale revisions after clearing', async () => {
    const f = await fixture();
    await f.weather.setDefault(10, { revision: 0, location: { ...location, latitude: 39.961111, longitude: 116.301234 } }, new AbortController().signal);
    expect(f.weather.getDefault(10)).toMatchObject({ revision: 1, location });
    expect(f.weather.getDefault(11).location).toBeNull();
    const restored = new WeatherService(f.storage, f.options); cleanup.push(() => restored.stop());
    await restored.initialize(); expect(restored.getDefault(10)).toMatchObject({ revision: 1, location });
    await f.weather.setDefault(10, { revision: 1, location: null }, new AbortController().signal);
    await expect(f.weather.setDefault(10, { revision: 1, location }, new AbortController().signal)).rejects.toThrow('CONFLICT');
    await f.access.authorize(-100, 'Group', 1, 0);
    expect(await f.executor.execute(invocation({ actorId: 10, chat: { id: -100, type: 'supergroup' } }), 'weather.default.get', {})).toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
  });
  it('caches weather without leaking another caller location label', async () => {
    const f = await fixture();
    await f.weather.query({ location: { ...location, label: 'Private user label' }, mode: 'current', days: 3 }, 'en', new AbortController().signal);
    const result = await f.weather.query({ location, mode: 'current', days: 3 }, 'en', new AbortController().signal);
    expect(result.location.label).toBe(location.label);
    expect(f.json).toHaveBeenCalledTimes(1);
  });
  it('bounds retained weather bytes before its entry-count limit and isolates returned objects', async () => {
    const f = await fixture();
    f.json.mockResolvedValue({ ...current, metadata: { attributions: Array.from({ length: 8 }, (_, i) => `https://example.com/${i}/${'x'.repeat(460)}`) } });
    const signal = new AbortController().signal;
    const input = { location, mode: 'current' as const, days: 3 };
    const first = await f.weather.query(input, 'en', signal);
    first.attributions[0] = 'https://changed.example/';
    expect((await f.weather.query(input, 'en', signal)).attributions[0]).not.toBe(first.attributions[0]);
    for (let i = 1; i < 20; i++) await f.weather.query({ ...input, location: { ...location, latitude: i } }, 'en', signal);
    expect(f.json).toHaveBeenCalledTimes(20);
    await f.weather.query(input, 'en', signal);
    expect(f.json).toHaveBeenCalledTimes(21);
  });
  it('shares bounded requests without letting one caller cancel another and drains actual work', async () => {
    const f = await fixture();
    const release = Promise.withResolvers<void>();
    f.json.mockImplementation(async () => { await release.promise; return current; });
    const signal = new AbortController().signal;
    const controller = new AbortController();
    const input = { location, mode: 'current' as const, days: 3 };
    const first = f.weather.query(input, 'en', controller.signal);
    const cancelled = expect(first).rejects.toThrow('CANCELLED');
    const second = f.weather.query({ ...input, location: { ...location, label: 'Other caller' } }, 'en', signal);
    const other = Array.from({ length: WEATHER_MAX_TASKS - 1 }, (_, i) => f.weather.query({ ...input, location: { ...location, latitude: i } }, 'en', signal));
    await expect(f.weather.query({ ...input, location: { ...location, latitude: 80 } }, 'en', signal)).rejects.toThrow('CAPACITY');
    expect(f.json).toHaveBeenCalledTimes(WEATHER_MAX_TASKS);
    controller.abort(); await cancelled;
    expect(f.json.mock.calls.every(([, request]) => !request.aborted)).toBe(true);
    release.resolve();
    expect((await second).location.label).toBe('Other caller');
    await Promise.all(other);
    const gate = Promise.withResolvers<void>();
    f.json.mockImplementation(async () => { await gate.promise; return current; });
    const pending = f.weather.query({ ...input, location: { ...location, latitude: 70 } }, 'en', signal);
    const rejected = expect(pending).rejects.toThrow('CANCELLED');
    let stopped = false;
    const stop = f.weather.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    gate.resolve(); await rejected; await stop;
    await expect(f.weather.query(input, 'en', signal)).rejects.toThrow('CANCELLED');
  });
  it('keeps duplicate place names as choices and rejects an incorrect parent region', async () => {
    const f = await fixture();
    f.json.mockImplementation(async url => url.pathname.includes('/geo/v2/') ? { code: '200', location: [
      { id: 'beijing', name: '朝阳', adm1: '北京市', adm2: '北京', country: '中国', lat: '39.9', lon: '116.4' },
      { id: 'changchun', name: '朝阳', adm1: '吉林省', adm2: '长春', country: '中国', lat: '43.8', lon: '125.3' },
      { id: 'liaoning', name: '朝阳', adm1: '辽宁省', adm2: '朝阳', country: '中国', lat: '41.6', lon: '120.4' },
      { id: 'county', name: '朝阳县', adm1: '辽宁省', adm2: '朝阳', country: '中国', lat: '41.5', lon: '120.4' },
    ] } : []);
    expect((await f.weather.search({ query: '朝阳区' }, 'zh-CN', new AbortController().signal)).locations).toHaveLength(2);
    expect((await f.weather.search({ query: '北京朝阳区' }, 'zh-CN', new AbortController().signal)).locations.map(item => item.id)).toEqual(['qweather:beijing']);
  });
  it('falls back transparently and does not forward QWeather headers to another vendor', async () => {
    const f = await fixture();
    f.json.mockImplementation(async url => {
      if (url.hostname.endsWith('qweatherapi.com')) throw new ProviderError('AUTH');
      return { main: { temp: 12, feels_like: 11, humidity: 60 }, weather: [{ id: 800, description: 'clear' }], wind: { speed: 3 }, dt: 1794182400 };
    });
    expect(await f.weather.query({ location, mode: 'current', days: 3 }, 'en', new AbortController().signal)).toMatchObject({ provider: 'openweather', fallback: true, temperature: 12, code: 800 });
    expect(f.json.mock.calls[1]![2]).toBeUndefined();
    expect(f.json.mock.calls[1]![0].searchParams.has('appid')).toBe(true);
  });
  it.each([
    ['北京市海淀区', '北京市海淀区', 'current', 3], ['北京海淀区明天天气', '北京海淀区', 'forecast', 2],
    ['明天北京天气', '北京', 'forecast', 2], ['Tokyo weather tomorrow', 'Tokyo', 'forecast', 2], ['weather in Tokyo', 'Tokyo', 'current', 3],
    ['東京の天気', '東京', 'current', 3], ['北京未来3天', '北京', 'forecast', 3],
  ] as const)('parses weather request %s', (input, query, mode, days) => {
    expect(parseWeatherIntent(input)).toEqual({ query, mode, days });
  });
  it('does not classify unrelated chat as a weather lookup', () => {
    expect(isWeatherIntent('北京海淀区天气')).toBe(true);
    expect(isWeatherIntent('今天聊天气氛不错')).toBe(false);
    expect(isWeatherIntent('/other 天气')).toBe(false);
  });
  it('can disable public Open-Meteo endpoints without making an unexpected fallback request', async () => {
    const json = vi.fn<ProviderJson>(async () => { throw new Error('Unexpected public request'); });
    const f = await coreFixture({ weather: { openMeteo: false, json } }); cleanup.push(f.close);
    await expect(f.weather.query({ location, mode: 'current', days: 3 }, 'en', new AbortController().signal)).rejects.toMatchObject({ fields: ['provider.NOT_CONFIGURED'] });
    expect(await f.weather.search({ query: '海淀区' }, 'zh-CN', new AbortController().signal)).toEqual({ locations: [] });
    expect(json).not.toHaveBeenCalled();
  });
  it('converts Chinese toponyms to Open-Meteo compatible pinyin with apostrophes and overrides', () => {
    expect(hanToPinyin('昆山')).toBe('kunshan');
    expect(hanToPinyin('杭州')).toBe('hangzhou');
    expect(hanToPinyin('吕梁')).toBe('luliang');
    expect(hanToPinyin('泰安')).toBe("tai'an");
    expect(hanToPinyin('淮安')).toBe("huai'an");
    expect(hanToPinyin('重庆')).toBe('chongqing');
    expect(hanToPinyin('厦门')).toBe('xiamen');
    expect(hanToPinyin('廈門')).toBe('xiamen');
    expect(hanToPinyin('佛山')).toBe('foshan');
    expect(hanToPinyin('臺北')).toBe('taipei');
  });
  it('enhances Open-Meteo Chinese lookup across city suffixes, province prefixes, and pinyin fallbacks', async () => {
    const db: Record<string, unknown[]> = {
      杭州市: [],
      杭州: [
        { id: 1808926, name: '杭州', admin1: '浙江', admin2: '杭州市', country: '中国', latitude: 30.29, longitude: 120.16, timezone: 'Asia/Shanghai', population: 11936010 },
        { id: 999001, name: '杭州', admin1: '四川', admin2: '甘孜藏族自治州', country: '中国', latitude: 30.1, longitude: 101.2, timezone: 'Asia/Shanghai' },
      ],
      厦门: [],
      厦门市: [{ id: 1790645, name: '厦门市', admin1: '福建省', country: '中国', latitude: 24.48, longitude: 118.08, timezone: 'Asia/Shanghai', population: 4617251 }],
      xiamen: [{ id: 1790645, name: '厦门市', admin1: '福建省', country: '中国', latitude: 24.48, longitude: 118.08, timezone: 'Asia/Shanghai', population: 4617251 }],
      佛山: [{ id: 999002, name: '佛山', admin1: '云南', admin2: '迪庆藏族自治州', country: '中国', latitude: 28.5, longitude: 98.9, timezone: 'Asia/Shanghai' }],
      佛山市: [{ id: 1811102, name: '佛山市', admin1: '广东', admin2: '佛山市', country: '中国', latitude: 23.02, longitude: 113.12, timezone: 'Asia/Shanghai', population: 9042509 }],
      foshan: [{ id: 1811102, name: '佛山市', admin1: '广东', admin2: '佛山市', country: '中国', latitude: 23.02, longitude: 113.12, timezone: 'Asia/Shanghai', population: 9042509 }],
      昆山: [{ id: 999003, name: '昆山', admin1: '福建省', admin2: '三明市', country: '中国', latitude: 26.2, longitude: 117.6, timezone: 'Asia/Shanghai' }],
      昆山市: [],
      kunshan: [{ id: 1804651, name: 'Kunshan', admin1: '江苏', admin2: '苏州市', country: '中国', latitude: 31.38, longitude: 120.95, timezone: 'Asia/Shanghai', population: 2092496 }],
      萧山区: [],
      萧山: [],
      xiaoshan: [{ id: 1790257, name: 'Xiaoshan', admin1: '浙江', admin2: '杭州市', country: '中国', latitude: 30.17, longitude: 120.26, timezone: 'Asia/Shanghai', population: 95234 }],
      番禺: [],
      番禺市: [],
      panyu: [
        { id: 999004, name: '潘峪', admin1: '甘肃', admin2: '天水市', country: '中国', country_code: 'CN', latitude: 34.5, longitude: 105.7, timezone: 'Asia/Shanghai' },
        { id: 999005, name: 'Panyul', admin1: '京畿道', country: '韩国', country_code: 'KR', latitude: 37.2, longitude: 126.8, timezone: 'Asia/Seoul' },
      ],
    };
    const json = vi.fn<ProviderJson>(async url => ({ results: db[url.searchParams.get('name') ?? ''] ?? [] }));
    const f = await coreFixture({ weather: { openMeteo: true, json } }); cleanup.push(f.close);
    const signal = new AbortController().signal;

    expect((await f.weather.search({ query: '杭州市' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['中国 / 浙江 / 杭州市 / 杭州']);
    expect((await f.weather.search({ query: '浙江省杭州市' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['中国 / 浙江 / 杭州市 / 杭州']);
    expect((await f.weather.search({ query: '浙江杭州' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['中国 / 浙江 / 杭州市 / 杭州']);
    expect((await f.weather.search({ query: '厦门' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['中国 / 福建省 / 厦门市']);
    expect((await f.weather.search({ query: '廈門' }, 'zh-TW', signal)).locations.map(item => item.label)).toEqual(['中国 / 福建省 / 厦门市']);
    expect((await f.weather.search({ query: '佛山' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['中国 / 广东 / 佛山市']);
    expect((await f.weather.search({ query: '昆山' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['中国 / 江苏 / 苏州市 / Kunshan']);
    expect((await f.weather.search({ query: '江苏昆山' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['中国 / 江苏 / 苏州市 / Kunshan']);
    expect((await f.weather.search({ query: '杭州萧山区' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['中国 / 浙江 / 杭州市 / Xiaoshan']);
    expect((await f.weather.search({ query: '番禺' }, 'zh-CN', signal)).locations).toEqual([]);
  });
  it('enhances OpenWeather Chinese lookup with province/state filtering, pinyin fallback, and latin district names', async () => {
    const db: Record<string, unknown[]> = {
      杭州市: [],
      杭州: [{ name: 'Hangzhou', local_names: { zh: '杭州市' }, lat: 30.29, lon: 120.16, country: 'CN', state: 'Zhejiang' }],
      厦门: [],
      厦门市: [],
      xiamen: [{ name: 'Xiamen', local_names: { zh: '厦门市' }, lat: 24.48, lon: 118.08, country: 'CN', state: 'Fujian' }],
      昆山: [],
      昆山市: [],
      kunshan: [{ name: 'Kunshan', lat: 31.38, lon: 120.95, country: 'CN', state: 'Jiangsu' }],
      萧山区: [],
      萧山: [],
      xiaoshan: [{ name: 'Xiaoshan', lat: 30.17, lon: 120.26, country: 'CN', state: 'Zhejiang' }],
      番禺: [],
      番禺市: [],
      panyu: [{ name: 'Panyul', lat: 37.2, lon: 126.8, country: 'KR', state: 'Gyeonggi-do' }],
      'New York': [{ name: 'New York', lat: 40.71, lon: -74.01, country: 'US', state: 'New York' }],
    };
    const json = vi.fn<ProviderJson>(async url => db[url.searchParams.get('q') ?? ''] ?? []);
    const f = await coreFixture({ weather: { openWeatherKey: 'TEST_ONLY_OWM_SECRET', openMeteo: false, json } }); cleanup.push(f.close);
    const signal = new AbortController().signal;

    expect((await f.weather.search({ query: '浙江省杭州市' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['CN / Zhejiang / 杭州市']);
    expect((await f.weather.search({ query: '厦门' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['CN / Fujian / 厦门市']);
    expect((await f.weather.search({ query: '廈門' }, 'zh-TW', signal)).locations.map(item => item.label)).toEqual(['CN / Fujian / 厦门市']);
    expect((await f.weather.search({ query: '江苏昆山' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['CN / Jiangsu / Kunshan']);
    expect((await f.weather.search({ query: '浙江昆山' }, 'zh-CN', signal)).locations).toEqual([]);
    expect((await f.weather.search({ query: '浙江萧山区' }, 'zh-CN', signal)).locations.map(item => item.label)).toEqual(['CN / Zhejiang / Xiaoshan']);
    expect((await f.weather.search({ query: '番禺' }, 'zh-CN', signal)).locations).toEqual([]);
    expect((await f.weather.search({ query: 'New York' }, 'en', signal)).locations.map(item => item.label)).toEqual(['US / New York']);
  });
});
