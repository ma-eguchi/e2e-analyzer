'use strict';
const seconds = ms => (ms / 1000).toFixed(2);
const pct = n => (100*n).toFixed(1) + '%';
const label = mode => mode === 'normal' ? '通常 CI' : 'Doctor';
const escape = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;')
  .replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');

function chart({rows,options}) {
  const main = rows.filter(r=>r.copies===2);
  const pairs = main.filter(r=>r.mode==='normal').map(a=>[a,main.find(b=>b.agents===a.agents && b.mode==='doctor')]);
  const height = pairs.length * 87 + 172;
  const cols = [
    ['依頼から結果通知まで',r=>r.wait.meanMs],
    ['ランナーの累積実行時間',r=>r.meanRunnerMs],
  ];
  const text = (x,y,str,size=15,fill='#173443',weight=500,anchor='start') =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" font-weight="${weight}" text-anchor="${anchor}">${escape(str)}</text>`;
  const colors = ['#546781','#00806c'];
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${height}" viewBox="0 0 960 ${height}" role="img" aria-label="同じ変更への重複依頼を含む実測比較" font-family="system-ui, sans-serif">
    <rect width="960" height="100%" rx="16" fill="#f4f7f9"/>`,
    text(28,39,'同じ変更に届く2件の依頼をまとめたときの効果',22,'#173443',700)];
  ['通常 CI','Doctor'].forEach((s,i)=>{
    const x = 713 + i*108;
    parts.push(`<rect x="${x}" y="24" width="15" height="15" fill="${colors[i]}" rx="3"/>`,text(x+23,38,s,16));
  });
  parts.push(text(28,86,'同時開発',15,'#506475',600));
  cols.forEach(([title,val],col)=>{
    const left = 125 + col*415;
    parts.push(text(left,86,title+(col ? '（秒 / 回）' : '（秒 / 依頼）'),17,'#173443',650));
    const max = Math.max(...main.map(val),1);
    pairs.forEach((pair,i)=>{
      const y = 102+i*87;
      if (col===0) parts.push(`<path d="M28 ${y}H932" stroke="#d3dee5"/>`,text(29,y+48,pair[0].agents+'体',21,'#173443',700));
      pair.forEach((r,j)=>{
        const w = Math.max(1, val(r)/max * 290);
        const top = y+15+29*j;
        parts.push(`<rect x="${left}" y="${top}" width="${w}" height="20" rx="3" fill="${colors[j]}"/>`,
          text(left+w+8,top+16,seconds(val(r)),16,colors[j],700));
      });
    });
  });
  parts.push(text(28,height-27,'ローカル実測   /   '+options.slots+'枠   /   各ジョブで Chromium 4ケース   /   各エージェントが初回2件と修正後1件を依頼',15,'#506475'),'</svg>');
  return parts.join('\n');
}
function table(headers, rows) {
  const cells = (tag,row) => '<tr>'+row.map(s=>'<' + tag + '>'+escape(s)+'</'+tag+'>').join('')+'</tr>';
  return '<div class="scroll" tabindex="0"><table><thead>'+cells('th',headers)+'</thead><tbody>'+
    rows.map(r=>cells('td',r)).join('')+'</tbody></table></div>';
}

function mobileChart(result) {
  const rows = result.rows.filter(r=>r.copies===2);
  return '<div class="mobile">' + [
    ['依頼から結果通知まで', r=>r.wait.meanMs],
    ['ランナーの累積実行時間', r=>r.meanRunnerMs],
  ].map(([title, value])=>{
    const max = Math.max(...rows.map(value),1);
    const lines = rows.map(r=>
      `<div class="bar ${r.mode === 'doctor' ? 'shared' : ''}"><span>${r.agents}体 ${label(r.mode)}</span><i style="width:${value(r)/max*100}%"></i><b>${seconds(value(r))}秒</b></div>`);
    return '<section><h2>'+title+'</h2>'+lines.join('')+'</section>';
  }).join('')+'</div>';
}

function batchView(b) {
  const { agents, mode, round, copies, jobs, requests, elapsedMs } = b;
  const title = `${agents}体　${label(mode)}　${round+1}回目　${jobs.length}ジョブ　${seconds(elapsedMs)}秒`;
  const rows = requests.map(r=>{
    const j = jobs[r.job-1];
    return [r.revision,r.copy,j.id,j.bug,seconds(r.accepted),seconds(j.start),seconds(r.notified),
      seconds(r.notified-r.accepted), j.outcome];
  });
  return `<details><summary>${copies===1?'対照　':''}${escape(title)}</summary>
    ${table(['変更','依頼','ジョブ','注入','受付 秒','開始 秒','通知 秒','待ち 秒','結果'],rows)}</details>`;
}
function html(result,batches) {
  const {rows,options,environment:env} = result;
  const subset = k=>rows.filter(r=>r.copies===k);
  const metrics = rows=>table(['体数','方式','回数','依頼','実行','重複率','平均待ち 秒','p95 秒','キュー 秒','累積 秒/回','全体 秒/回','検出','誤報'],
    rows.map(r=>[r.agents,label(r.mode),r.batches,r.requests,r.jobs,pct(r.duplicateRate),seconds(r.wait.meanMs),
      seconds(r.wait.p95Ms),seconds(r.queue.meanMs),seconds(r.meanRunnerMs),seconds(r.meanElapsedMs),
      r.detected+'/'+r.injected,r.falsePositive+'/'+r.controls]));
  const total = batches.reduce((s,b)=>s+b.jobs.length,0);
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>複数エージェントが使う CI の待ち時間 | E2E Doctor</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f7f9;color:#173443;font:16px/1.75 system-ui,sans-serif}
main{width:min(1180px,100%);margin:auto;padding:32px clamp(12px,3vw,40px) 65px}
header{color:#007060;font-size:14px;font-weight:750;letter-spacing:.08em}h1{font-size:clamp(25px,4.5vw,40px);line-height:1.35;margin:.45em 0}
h2{font-size:21px;margin:0 0 12px}section{border:1px solid #dce6e9;border-radius:14px;background:white;margin:20px 0;padding:clamp(12px,2vw,24px)}
p{max-width:58em;overflow-wrap:anywhere}svg{display:block;max-width:100%;height:auto;margin:auto}
.scroll{overflow:auto}table{font-size:14px;border-collapse:collapse;white-space:nowrap;width:100%;text-align:right;font-variant-numeric:tabular-nums}
td,th{padding:9px 8px;border-bottom:1px solid #e1e8eb}th{background:#eef3f6;font-size:13px}
tr:nth-child(even){background:#f2faf8}details{border-top:1px solid #dce6e9}summary{cursor:pointer;padding:12px 0;font-weight:600}
small,footer{display:block;color:#4b6574;margin-top:12px;font-size:14px;overflow-wrap:anywhere}
.mobile{display:none}
@media(max-width:760px){.wide{display:none}.mobile{display:block}section{margin:14px 0}body{font-size:15px}summary{font-size:14px}
.bar{display:grid;align-items:center;grid-template-columns:85px 1fr 72px;gap:5px;font-size:13px;font-variant-numeric:tabular-nums}
.bar i{height:11px;border-radius:2px;background:#546781}.bar b{text-align:right}.shared{color:#007060;margin-bottom:10px}.shared i{background:#00806c}
.scroll:has(table)::before{content:'横にスクロールして全列を表示';display:block;color:#4b6574;font-size:12px}}
</style></head><body><main><header>E2E DOCTOR　/　PLAYWRIGHT</header>
<h1>同じ変更の CI を何回走らせるか</h1>
<p>模擬エージェントは初回の変更を同時に2回、修正版を1回依頼します。通常 CI は全件を実行し、Doctor は同じ変更の処理が終わるまで結果を共有します。両方式ともローカルで同時に実行できるのは ${options.slots} ジョブです。</p>
<div class="wide">${chart(result)}</div>${mobileChart(result)}
<section><h2>依頼の3分の1が重複する条件</h2>${metrics(subset(2))}
<p>待ち時間は1依頼の受付から結果通知まで。p95 は小さい順に並べて95%に達する順位の値です。キューはジョブ開始までの平均で、開始後に合流した場合は0秒です。</p>
<p>累積は各ジョブの実行時間を並列分も足した値です。全体は全エージェントの修正版まで終わる所要時間です。両列とも複数回測った場合は1回あたりの平均で、依頼・実行・検出・誤報は合計です。重複率は同じ変更に対する余分な実行数を実行数で割ります。</p></section>
${subset(1).length?'<section><h2>対照実験　各変更を1回だけ依頼</h2>'+metrics(subset(1))+
'<small>どちらも同じ件数を実行します。時間差にはマシンの混雑や起動時間のばらつきが含まれます。</small></section>':''}
<section><h2>故障注入と検出の照合</h2>
<p>初回の変更ごとに5種類から1つを注入。指定ケースの検査名、期待値、観測値が一致したら1検出です。修正版への失敗通知を誤報として集計します。重複依頼を検出数に加算しません。</p>
${table(['体数','方式','割引','送料','決済拒否','二重注文','カート','検出の不一致'],subset(2).map(r=>[
r.agents,label(r.mode),...['coupon','shipping','decline','duplicate','cart'].map(k=>{const f=r.perFault[k];return f?f.detected+'/'+f.injected:'未実施'}),r.inconsistent]))}
<small>対象は既知の故障と固定4ケースです。未知の不具合、非決定的な失敗、実際の GitHub Actions の待ち時間は評価していません。</small></section>
<section><h2>依頼ごとの時刻</h2><p>各回の開始を0秒とします。同じ回でジョブ番号が一致する依頼には同じ結果を返しています。</p>
${batches.map(batchView).join('')}</section>
<footer>全 ${total} ジョブ　/　${escape(env.cpu)}　${escape(env.os)}　/　Node ${escape(env.node)}　Playwright ${escape(env.playwright)}　Chromium ${escape(env.browser)}　/　追加遅延 ${options.latencyMs} ms<br>実験コード ${escape(env.code)}</footer>
</main></body></html>`;
}
module.exports = { html, chart, mobileChart };
