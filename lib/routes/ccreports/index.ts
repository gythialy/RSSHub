import { load } from 'cheerio';
import type { Context } from 'hono';
import pMap from 'p-map';

import type { DataItem, Route } from '@/types';
import cache from '@/utils/cache';
import ofetch from '@/utils/ofetch';
import { getRouteLimit } from '@/utils/route-limit';
import { parseDate } from '@/utils/time';

const rootUrl = 'https://www.ccreports.com.cn';
const datePattern = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/;

// 频道取站点导航里的一级栏目，路径与站点 URL 一致；「关于我们」这类静态页不是频道，未收录
const channels = {
    food: '食品',
    health: '快讯',
    rihua: '日化',
    baby: '母婴',
    electron: '数码',
    homeElect: '家电',
    home: '房产',
    homeTool: '家居',
    zerenluntan: '责任论坛',
    xiaofeidiaocha: '消费调查',
    ccr: 'CCR测评',
    goodthings: '好东西',
};

// 首页「消费要闻」板块自 2026-10-31 起未再更新，快讯是站点更新最频繁的栏目，故作为默认频道
const defaultChannel = 'health';

export const route: Route = {
    path: '/article/:category?',
    categories: ['shopping'],
    example: '/ccreports/article',
    parameters: {
        category: {
            description: '频道，留空等同于 `health`',
            default: defaultChannel,
            options: Object.entries(channels).map(([value, label]) => ({ value, label })),
        },
    },
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
    },
    radar: [
        {
            source: ['www.ccreports.com.cn/'],
            target: `/article/${defaultChannel}`,
        },
        ...Object.keys(channels).map((channel) => ({
            source: [`www.ccreports.com.cn/${channel}/`],
            target: `/article/${channel}`,
        })),
    ],
    name: '频道文章',
    description: '频道取值见上表，默认 `health`（快讯）',
    maintainers: ['EsuRt', 'Fatpandac'],
    handler,
    url: 'www.ccreports.com.cn/health/',
};

async function fetchDetail(url: string) {
    return await cache.tryGet(url, async () => {
        const response = await ofetch(url, { responseType: 'text' as const });
        const $ = load(response);

        const meta = $('div.newbox .newtit p').first().text();
        const description = $('div.pdbox').html()?.trim();
        const author = /作者[：:]\s*(\S+)/.exec(meta)?.[1];
        const dateText = datePattern.exec(meta)?.[1];

        return {
            ...(description && { description }),
            ...(author && { author }),
            ...(dateText && { pubDate: parseDate(dateText, 'YYYY-MM-DD HH:mm:ss', 8) }),
        };
    });
}

async function handler(ctx: Context) {
    const channel = ctx.req.param('category') ?? defaultChannel;
    const channelName = channels[channel];
    if (!channelName) {
        throw new Error(`Invalid category: ${channel}. Valid categories are: ${Object.keys(channels).join(', ')}`);
    }

    const limit = getRouteLimit(ctx, 30);
    const listUrl = `${rootUrl}/${channel}/`;
    const response = await ofetch(listUrl, { responseType: 'text' as const });
    const $ = load(response);

    const list = $('div.main-left div.demo-1 div.item')
        .toArray()
        .map((item): DataItem | null => {
            const $item = $(item);
            const href = $item.find('a').attr('href');
            const title = $item.find('a').attr('title') ?? $item.find('.p-title-box p').text().trim();
            if (!href || !title) {
                return null;
            }

            const dateText = $item.find('a > p').text().trim();
            const dateMatch = datePattern.exec(dateText);

            return {
                title,
                link: new URL(href, rootUrl).href,
                ...(dateMatch && { pubDate: parseDate(dateMatch[1], 'YYYY-MM-DD HH:mm:ss', 8) }),
            };
        })
        .filter((item) => item !== null)
        .slice(0, limit);

    const items = await pMap(
        list,
        async (item) => {
            try {
                return { ...item, ...(await fetchDetail(item.link!)) };
            } catch {
                return item;
            }
        },
        { concurrency: 3 }
    );

    return {
        title: `消费者报道 - ${channelName}`,
        link: listUrl,
        item: items,
    };
}
