// Visible to anyone sitting at this computer whenever it is being viewed or
// controlled. The window is excluded from screen capture.
const P = window.wheelhousePrompt;
const text = document.getElementById('text');
function draw(list) {
  if (!list.length) { text.textContent = ''; return; }
  const names = list.map((s) => s.name).join(' and ');
  const verb = list.every((s) => s.mode === 'view') ? 'Viewed from' : 'Controlled from';
  text.replaceChildren(document.createTextNode(`${verb} `), Object.assign(document.createElement('strong'), { textContent: names }));
  const codes = list.filter((s) => s.linkCode).map((s) => `${s.name}: ${s.linkCode}`).join(', ');
  text.title = codes ? `Encrypted and verified. Link code ${codes}` : 'Securing the link';
}
draw(await P.bannerInfo());
P.onBanner(draw);
document.getElementById('end').onclick = () => P.end(null);
