// Static markup only. Neither instance passes session or task data into the shell.
export const brand = `<b class="brand"><svg aria-hidden="true" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="10" fill="#6048df"/><circle cx="15" cy="17" r="7" fill="none" stroke="white" stroke-width="4"/><circle cx="24" cy="8" r="3" fill="#ccff93"/></svg>EverDot</b>`;

export const orbit = `<div class="orbit" aria-hidden="true">
<svg viewBox="0 0 400 260" fill="none">
<defs>
<radialGradient id="sphere" cx=".32" cy=".15" r=".87"><stop stop-color="#e5e2ff"/><stop offset=".45" stop-color="#a79aff"/><stop offset="1" stop-color="#5037d0"/></radialGradient>
<pattern id="grid" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="8" cy="8" r="1" fill="#7466bf" opacity=".22"/></pattern>
</defs>
<rect width="400" height="260" fill="url(#grid)"/>
<g transform="rotate(-21 200 130)">
<ellipse cx="200" cy="130" rx="176" ry="62" stroke="#9689ed"/>
<ellipse cx="200" cy="130" rx="151" ry="46" stroke="#aca2ff" stroke-dasharray="4 6"/>
<circle cx="200" cy="130" r="84" fill="url(#sphere)"/>
<path d="M24 130a176 62 0 0 0 352 0" stroke="#fff" stroke-width="3"/>
<circle cx="66" cy="170" r="12" fill="#bcf978" stroke="#89c84e"/>
<circle cx="334" cy="90" r="8" fill="#6048df"/>
</g>
<g stroke="#24194f" stroke-linecap="round" stroke-width="10"><path d="M183 110v12m34-12v12"/></g>
<path d="M83 38q2 20 20 20-18 2-20 20-2-18-20-20 18 0 20-20M320 172q2 14 14 14-12 2-14 14-2-12-14-14 12 0 14-14" fill="#6b54de"/>
</svg></div>`;

export function icon(path: string) {
  return `<svg width="19" height="19" aria-hidden="true" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="${path}"/></svg>`;
}

export const shell = `
:root{font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;color:#232437;background:#fafafd;--accent:#6048db;--soft:#efecff;--muted:#65687c;--line:#e4e4ef}
*{box-sizing:border-box;min-width:0}
[hidden]{display:none!important}
body,h1,h2,p{margin:0}
h1{font-size:27px;letter-spacing:-.04em}
h2{font-size:20px}
h3{font-size:15px;margin:20px 0 7px}
p,small{color:var(--muted)}
small{font-size:13px}
.brand,.heading,.pair,.actions,aside button,aside a{display:flex;align-items:center;gap:10px}
.brand{font-size:22px;letter-spacing:-1px}
.heading{justify-content:space-between;flex-wrap:wrap;margin-bottom:22px}
.actions{flex-wrap:wrap;margin:16px 0}
label{display:block;font-size:14px;font-weight:550}
input,textarea,select,button,aside a{font:inherit;color:inherit;background:white;padding:10px 13px;border:1px solid #dadbe7;border-radius:10px;max-width:100%}
input,textarea,select{font-weight:400;width:100%;margin-top:6px;display:block}
textarea{resize:vertical}
button,aside a{cursor:pointer;font-size:14px;font-weight:550;padding:8px 14px;overflow-wrap:anywhere;text-decoration:none}
button:hover,aside a:hover{border-color:var(--accent);color:var(--accent)}
:focus-visible{outline:3px solid #9586f5;outline-offset:2px}
button:disabled{opacity:.5;cursor:wait}
.primary{background:var(--accent);color:white;border-color:transparent;box-shadow:0 3px 7px #4a2ec61a}
.primary:hover{background:#4a32bf;color:white}
.danger,#validation,#status{color:#a63822}
.gate{display:grid;grid-template-columns:1fr 1fr;margin:15vh auto 30px;width:min(910px,94%);background:white;border:1px solid var(--line);border-radius:26px;overflow:hidden;box-shadow:0 22px 80px #36316b0c}
.intro{background:linear-gradient(140deg,#f0efff,#e1dcff);padding:32px;display:flex;flex-direction:column;justify-content:space-between;gap:20px}
.intro small{color:#51458c;text-align:center;letter-spacing:.14em}
.orbit svg{display:block;width:100%}
.connect{padding:60px 44px;align-self:center}
.connect p{margin:6px 0 26px}
.connect small{display:block;margin-top:18px}
.connect button{width:100%;margin-top:18px;padding:11px}
aside{position:fixed;inset:0 auto 0 0;width:226px;background:#f3f3fa;border-right:1px solid var(--line);padding:26px 17px;display:flex;flex-direction:column;gap:16px;overflow:auto}
aside .brand{margin:0 9px 14px}
aside button,aside a{background:transparent;border-color:transparent;width:100%;text-align:left;color:#53566b}
aside button:hover,aside a:hover{background:white;border-color:transparent}
aside .chosen{color:#5137c4;background:#e6e2ff}
aside small{display:block;margin:4px 12px}
aside footer{margin-top:auto;border-top:1px solid var(--line);padding-top:14px}
.content{margin-left:226px;padding:36px clamp(22px,4vw,78px) 60px;max-width:1560px}
article,dialog,.empty{background:white;border:1px solid var(--line);border-radius:17px;padding:26px;overflow-wrap:anywhere}
article h2{margin:12px 0;white-space:pre-wrap}
article section{border-top:1px solid var(--line);margin-top:20px;padding-top:14px}
#error,#status:not(:empty){background:#fff0df;color:#7c3a15;padding:12px;text-align:center;position:sticky;top:0;z-index:2}
@media(max-width:800px){
.gate{grid-template-columns:1fr;margin:5vh auto;width:min(94%,460px)}
.intro{padding:18px 24px;flex-direction:row;align-items:center}
.intro .orbit{width:112px}.intro small{display:none}
.connect{padding:28px 24px}
aside{position:static;width:auto;display:grid;grid-template-columns:1fr auto;gap:12px;padding:16px;border:0}
aside .brand{margin:0}
aside footer,aside nav{display:flex;align-items:center;grid-column:1/-1;padding:0;border:0;flex-wrap:wrap}
aside button,aside a{width:auto;padding:7px 10px}
aside footer button{margin-left:auto}
.content{margin:0;padding:20px 16px}
article,dialog,.empty{padding:18px}
h1{font-size:23px}
}
`;
