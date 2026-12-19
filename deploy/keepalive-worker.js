// Cloudflare Workers 免费层的保活脚本（比 GitHub Actions 稳：不会被 60 天无活动自动关掉）。
//
// 用法：
//   1. dash.cloudflare.com -> Workers -> Create -> 粘贴本文件 -> Deploy
//   2. Settings -> Triggers -> Cron Schedules 填:  */10 * * * *
//   3. 把下面的 URL 改成你的 Render 服务地址，再 Deploy 一次
const URL = 'https://你的服务.onrender.com';

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      fetch(URL + '/health', { cf: { cacheTtl: 0 } })
        .then((r) => console.log('keepalive', r.status))
        .catch((e) => console.log('keepalive failed', e.message)),
    );
  },
};
