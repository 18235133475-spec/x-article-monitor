#!/usr/bin/env node
// Usage: node profile.js <handle>  -> JSON with the author's public profile (name, bio, counts)
require('./env').loadEnv();
const X = require('./xlib');
(async () => {
  const handle = (process.argv[2] || '').replace(/^@/, '');
  if (!handle) X.die('用法: profile.js <handle>');
  const { browser, context } = await X.openBrowser();
  try {
    const page = await context.newPage();
    const cap = X.captureGraphql(page);
    await page.goto(`https://x.com/${handle}`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    let user;
    const find = () => {
      for (const c of cap) {
        const stack = [c.json];
        while (stack.length) {
          const o = stack.pop();
          if (!o || typeof o !== 'object') continue;
          const sn = (o.core && o.core.screen_name) || (o.legacy && o.legacy.screen_name);
          if (sn && String(sn).toLowerCase() === handle.toLowerCase() && (o.__typename === 'User' || o.legacy || o.profile_bio)) return o;
          for (const v of Object.values(o)) stack.push(v);
        }
      }
    };
    for (let i = 0; i < 12 && !(user = find()); i++) await new Promise((r) => setTimeout(r, 1500));
    await X.assertLoggedIn(page);
    if (!user) X.die(`没有拿到 @${handle} 的资料（账号不存在、被封或接口变化）。页面: ${page.url()}`, 5);
    // X moved most fields out of `legacy` (relationship_counts, tweet_counts, website, ...); read both shapes.
    const l = user.legacy || {};
    const rc = user.relationship_counts || {}, tc = user.tweet_counts || {};
    const urls = ((l.entities && l.entities.url && l.entities.url.urls) || []).map((u) => u.expanded_url).filter(Boolean);
    const label = user.affiliates_highlighted_label && user.affiliates_highlighted_label.label;
    const first = (...v) => v.find((x) => x !== undefined && x !== null);
    console.log(JSON.stringify({
      handle: (user.core && user.core.screen_name) || l.screen_name || handle,
      name: (user.core && user.core.name) || l.name || '',
      bio: (user.profile_bio && user.profile_bio.description) || l.description || '',
      location: (user.location && user.location.location) || l.location || '',
      website: (user.website && user.website.url) || urls[0] || '',
      affiliation: (label && label.description) || '',
      followers: first(rc.followers, l.followers_count), following: first(rc.following, l.friends_count), posts: first(tc.tweets, l.statuses_count),
      joined: (user.core && user.core.created_at) || l.created_at || '',
      verified: !!(user.is_blue_verified || (user.verification && user.verification.verified)),
    }, null, 2));
  } finally { await browser.close(); }
})().catch((e) => X.die(e.stack || e.message));
