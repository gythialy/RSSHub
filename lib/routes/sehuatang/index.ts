import { load } from 'cheerio';
import pMap from 'p-map';
import type { BrowserContext } from 'patchright';

import type { DataItem, Route } from '@/types';
import cache from '@/utils/cache';
import logger from '@/utils/logger';
import { getPlaywrightPage } from '@/utils/playwright';
import { getRouteLimit } from '@/utils/route-limit';
import { parseDate } from '@/utils/time';

const host = 'https://www.sehuatang.net/';

const forumIdMaps = {
    // 原创 BT 电影
    gcyc: '2', //     国产原创
    yzwmyc: '36', //  亚洲无码原创
    yzymyc: '37', //  亚洲有码原创
    gqzwzm: '103', // 高清中文字幕
    sjxz: '107', //   三级写真
    vr: '160', //     VR 视频
    srym: '104', //   素人有码
    omwm: '38', //    欧美无码
    '4k': '151', //   4K 原版
    hgzb: '152', //   韩国主播
    dmyc: '39', //    动漫原创
    // 色花图片
    yczp: '155', //   原创自拍
    ztzp: '125', //   转贴自拍
    hrjp: '50', //    华人街拍
    yzxa: '48', //    亚洲性爱
    omxa: '49', //    欧美性爱
    ktdm: '117', //   卡通动漫
    ttxz: '165', //   套图下载

    zhtl: '95', //    综合讨论
    // no longer updated/available
    mrhj: '106', //   每日合集
    ai: '113', //     AI 换脸电影
    ydsc: '111', //   原档收藏 WMV
    hrxazp: '98', //  华人性爱自拍
};

export const route: Route = {
    path: ['/bt/:subforumid?', '/picture/:subforumid', '/:subforumid?/:type?', '/:subforumid?', ''],
    categories: ['multimedia'],
    example: '/sehuatang/36/368',
    parameters: {
        subforumid: '版块 id 或板块名称（见下表）, 为空默认高清中文字幕',
        type: '类型 id, 可在分区类型过滤后的 URL 中找到',
    },
    name: 'Forum',
    maintainers: ['qiwihui', 'junfengP', 'nczitzk'],
    handler,
    features: {
        nsfw: true,
        supportBT: true,
    },
    description: `**原创 BT 电影**

| 国产原创 | 亚洲无码原创 | 亚洲有码原创 | 高清中文字幕 | 三级写真 | VR 视频 | 素人有码 | 欧美无码 | 韩国主播 | 动漫原创 | 综合讨论 |
| -------- | ------------ | ------------ | ------------ | -------- | ------- | -------- | -------- | -------- | -------- | -------- |
| gcyc     | yzwmyc       | yzymyc       | gqzwzm       | sjxz     | vr      | srym     | omwm     | hgzb     | dmyc     | zhtl     |

**色花图片**

| 原创自拍 | 转贴自拍 | 华人街拍 | 亚洲性爱 | 欧美性爱 | 卡通动漫 | 套图下载 |
| -------- | -------- | -------- | -------- | -------- | -------- | -------- |
| yczp     | ztzp     | hrjp     | yzxa     | omxa     | ktdm     | ttxz     |`,
};

// 10 minutes is the safety-net close timer; `destroy()` closes the browser right after all pages are fetched
const browserCloseTimeout = 10 * 60 * 1000;
const detailConcurrency = 5;
const detailGotoTimeout = 20000;
// TLS/HTTP2 fingerprint that passes the site's Cloudflare check without a browser process
const httpImpersonate = 'chrome124';
const safeCookieDomain = 'www.sehuatang.net';

type DetailItem = DataItem & { link: string };
type Feed = { title: string; link: string; item: DataItem[] };

function extractSafeId(html: string): string | undefined {
    return load(html)('script:contains("safeid")')
        .text()
        .match(/safeid\s*=\s*'(.+)';/)?.[1];
}

function parseDetailHtml(detailHtml: string, info: DetailItem): DataItem {
    const $ = load(detailHtml);
    const postMessage = $('div[id^="postmessage"], td[id^="postmessage"]').slice(0, 1);
    // guests get this notice instead of the post, so only the listed details are left
    if (/本帖要求阅读权限高于 \d+ 才能浏览/.test($('#messagetext').text())) {
        return info;
    }
    const images = $(postMessage).find('img');
    for (const image of images) {
        const file = $(image).attr('file');
        if (!file || file === 'undefined') {
            $(image).replaceWith('');
        } else {
            $(image).replaceWith($(`<img src="${file}">`));
        }
    }
    // also parse image url from `.pattl`
    const pattl = $('.pattl');
    const pattlImages = $(pattl).find('img');
    for (const pattlImage of pattlImages) {
        const file = $(pattlImage).attr('file');
        if (!file || file === 'undefined') {
            $(pattlImage).replaceWith('');
        } else {
            $(pattlImage).replaceWith($(`<img src="${file}" />`));
        }
    }
    postMessage.append($(pattl));
    $('em[onclick]').remove();

    info.description = (postMessage.html() || '抓取原帖失败').replaceAll('ignore_js_op', 'div');

    const postDate = $('.authi em').first();
    const dateString = postDate.find('span').attr('title') ?? postDate.text().replace('发表于', '').trim();
    if (dateString) {
        info.pubDate = parseDate(dateString, 8);
    }

    const magnet = postMessage.find('div.blockcode li').first().text();
    const isMag = magnet.startsWith('magnet');
    const torrent = postMessage.find('p.attnm a').attr('href');

    if (isMag) {
        info.enclosure_url = magnet;
        info.enclosure_type = 'application/x-bittorrent';
    } else if (torrent) {
        info.enclosure_url = new URL(torrent, host).href;
        info.enclosure_type = 'application/octet-stream';
    }

    return info;
}

function parseForumHtml(forumHtml: string, limit: number) {
    const $ = load(forumHtml);
    const list = $('#threadlisttableid tbody[id^=normalthread]')
        .slice(0, limit)
        .toArray()
        .map((item): DataItem => {
            const $item = $(item);
            const hasCategory = $item.find('th em a').length;
            const postDate = $item.find('td.by em').first();
            // only posts of the last week have the title, older ones show the date itself
            const dateString = postDate.find('span span').attr('title') ?? postDate.text();
            return {
                title: `${hasCategory ? `[${$item.find('th em a').text()}]` : ''} ${$item.find('a.xst').text()}`,
                link: host + $item.find('a.xst').attr('href'),
                pubDate: dateString ? parseDate(dateString, 8) : undefined,
                author: $item.find('td.by cite a').first().text(),
            };
        })
        .filter((item): item is DetailItem => item.link !== undefined);

    return {
        title: `色花堂 - ${$('#pt > div:nth-child(1) > a:last-child').text()}`,
        hasThreadList: $('#threadlisttableid').length > 0,
        list,
    };
}

async function buildFeed(link: string, title: string, list: DetailItem[], fetchDetail: (info: DetailItem) => Promise<DataItem>): Promise<Feed> {
    const out = await pMap(
        list,
        async (info) => {
            try {
                return await cache.tryGet(info.link, () => fetchDetail(info));
            } catch (error) {
                logger.warn(`Failed to fetch the detail page ${info.link}: ${error instanceof Error ? error.message : String(error)}`);
                return info;
            }
        },
        { concurrency: detailConcurrency }
    );

    return {
        title,
        link,
        item: out,
    };
}

async function fetchDetailPage(context: BrowserContext, info: DetailItem): Promise<DataItem> {
    const detailPage = await context.newPage();
    try {
        await detailPage.goto(info.link, { waitUntil: 'domcontentloaded', timeout: detailGotoTimeout });
        return parseDetailHtml(await detailPage.content(), info);
    } finally {
        await detailPage.close();
    }
}

async function fetchViaHttp(ctx, link: string): Promise<Feed | undefined> {
    // Loaded on demand: impers initialises its native libcurl binding at import time,
    // which route enumeration at build time cannot satisfy.
    const { Session } = await import('impers');
    const session = new Session();
    try {
        const home = await session.get(host, { impersonate: httpImpersonate });
        const safeId = home.statusCode === 200 ? extractSafeId(home.text) : undefined;
        if (!safeId) {
            return undefined;
        }
        session.cookies.set('_safe', safeId, { domain: safeCookieDomain, path: '/' });

        const forum = await session.get(link, { impersonate: httpImpersonate });
        if (forum.statusCode !== 200) {
            return undefined;
        }
        const { title, hasThreadList, list } = parseForumHtml(forum.text, getRouteLimit(ctx, 25));
        if (!hasThreadList || list.length === 0) {
            return undefined;
        }

        return await buildFeed(link, title, list, async (info) => {
            const detail = await session.get(info.link, { impersonate: httpImpersonate });
            if (detail.statusCode !== 200) {
                throw new Error(`HTTP ${detail.statusCode}`);
            }
            return parseDetailHtml(detail.text, info);
        });
    } finally {
        await session.close();
    }
}

async function fetchViaBrowser(ctx, link: string): Promise<Feed> {
    // The site is behind a Cloudflare challenge and requires a `_safe` cookie (generated on the homepage)
    // to render the thread list. Fallback for when the HTTP fingerprint fetch does not get through.
    const { context, destroy, page } = await getPlaywrightPage(host, {
        closeTimeout: browserCloseTimeout,
        onBeforeLoad: async (page) => {
            await page.route('**/*', async (route) => {
                const request = route.request();
                return request.resourceType() === 'document' ? await route.continue() : await route.abort();
            });
        },
    });

    try {
        // Wait for the Cloudflare challenge to resolve, then extract `safeid` from the homepage
        try {
            await page.waitForFunction(() => document.body.getHTML().includes('safeid'), null, { timeout: 30000 });
        } catch {
            logger.warn(`Timed out waiting for the Cloudflare challenge to resolve on ${host}`);
        }

        const safeId = extractSafeId(await page.content());
        if (safeId) {
            await context.addCookies([{ name: '_safe', value: safeId, domain: safeCookieDomain, path: '/' }]);
        } else {
            logger.warn(`Failed to extract safeid from ${host}, the thread list may be empty`);
        }

        await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 20000 });
        try {
            await page.waitForSelector('#threadlisttableid', { timeout: 20000 });
        } catch {
            logger.warn(`Timed out waiting for the thread list on ${link}`);
        }
        const { title, list } = parseForumHtml(await page.content(), getRouteLimit(ctx, 25));

        return await buildFeed(link, title, list, (info) => fetchDetailPage(context, info));
    } finally {
        await destroy();
    }
}

async function handler(ctx) {
    const subformName = ctx.req.param('subforumid') ?? 'gqzwzm';
    const subformId = Object.hasOwn(forumIdMaps, subformName) ? forumIdMaps[subformName] : subformName;
    const type = ctx.req.param('type');
    const typefilter = type ? `&filter=typeid&typeid=${type}` : '';
    const link = `${host}forum.php?mod=forumdisplay&orderby=dateline&fid=${subformId}${typefilter}`;

    try {
        const httpFeed = await fetchViaHttp(ctx, link);
        if (httpFeed) {
            return httpFeed;
        }
        logger.warn(`HTTP fingerprint fetch did not pass the Cloudflare challenge on ${host}, falling back to browser`);
    } catch (error) {
        logger.warn(`HTTP fingerprint fetch failed on ${host}, falling back to browser: ${error instanceof Error ? error.message : String(error)}`);
    }

    return await fetchViaBrowser(ctx, link);
}
