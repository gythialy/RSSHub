import type { Route } from '@/types';
import ofetch from '@/utils/ofetch';
import { getRouteLimit } from '@/utils/route-limit';
import { parseDate } from '@/utils/time';

export const route: Route = {
    path: '/',
    categories: ['multimedia'],
    example: '/abskoop',
    radar: [
        {
            source: ['ahhhhfs.com/'],
            target: '',
        },
    ],
    name: '存档列表',
    maintainers: ['zhenhappy'],
    handler,
    url: 'ahhhhfs.com/',
    features: {
        nsfw: true,
    },
};

async function handler(ctx) {
    const requestedLimit = getRouteLimit(ctx, 10);
    const limit = Math.min(Math.max(requestedLimit, 1), 100);
    const posts = await ofetch('https://www.ahhhhfs.com/wp-json/wp/v2/posts', {
        query: {
            per_page: limit,
            _embed: '',
        },
    });
    const items = posts
        .map((post) => ({
            title: post.title?.rendered ?? '',
            link: post.link,
            pubDate: post.date_gmt ? parseDate(`${post.date_gmt}Z`) : undefined,
            updated: post.modified_gmt ? parseDate(`${post.modified_gmt}Z`) : undefined,
            author:
                post._embedded?.author
                    ?.filter((author) => author.name)
                    .map((author) => author.name)
                    .join(', ') || undefined,
            category: post._embedded?.['wp:term']
                ?.flat()
                .filter((term) => term.taxonomy === 'category')
                .map((term) => term.name),
            description: post.content?.rendered,
        }))
        .filter((item) => item.title);

    return {
        title: 'ahhhhfs-A姐分享',
        link: 'https://www.ahhhhfs.com',
        description:
            'A姐分享，分享各种网络云盘资源、BT种子、高清电影电视剧和羊毛福利，收集各种有趣实用的软件和APP的下载、安装、使用方法，发现一些稀奇古怪的的网站，折腾一些有趣实用的教程，关注谷歌苹果等互联网最新的资讯动态，探索新领域，发现新美好，分享小快乐。',
        item: items,
    };
}
