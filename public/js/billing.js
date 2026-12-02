/* تكافل — التسجيل، التجربة المجانية، الباقات والاشتراكات */
'use strict';
let SUB = null, PLANS = [], PAYWALL = false, TID = '';
const waMsg = t => `${WA_LINK}?text=${encodeURIComponent(t)}`;
const dFull = ts => ts ? new Date(ts).toLocaleDateString('en-GB') : '—';

/* ---------- إنشاء حساب ---------- */
function showReg(on) { $('#lform').style.display = on ? 'none' : ''; $('#rform').style.display = on ? '' : 'none'; $('#le').style.display = 'none'; }
const REG_ERR = { email_taken: 'هذا البريد مسجّل مسبقاً — سجّل الدخول بدلاً من ذلك', bad_email: 'البريد الإلكتروني غير صحيح', short_password: 'كلمة المرور يجب ألا تقل عن 6 أحرف', bad_name: 'أدخل اسم المؤسسة واسمك (حرفان على الأقل)', too_many_attempts: 'محاولات كثيرة — حاول لاحقاً' };
async function doRegister() {
  const b = $('#rb'), e = $('#le'); e.style.display = 'none';
  const v = id => $(id).value.trim();
  if ($('#rp').value !== $('#rp2').value) { e.textContent = 'كلمتا المرور غير متطابقتين'; e.style.display = 'block'; return; }
  b.disabled = true;
  try {
    const d = await API('/register', { method: 'POST', body: JSON.stringify({ org: v('#ro'), name: v('#rn'), email: v('#re'), password: $('#rp').value }) });
    TOK = d.token; try { localStorage.setItem('tk', TOK); } catch {}
    await boot(true); logOp('إنشاء', 'النظام', 'إنشاء حساب تجريبي'); save(); go('home');
    T(`🎉 مرحباً بك! لديك ${SUB ? SUB.limit : 15} عملية مجانية للتجربة`);
  } catch (x) { b.disabled = false; e.textContent = REG_ERR[x.message] || 'تعذّر إنشاء الحساب — حاول مرة أخرى'; e.style.display = 'block'; }
}

/* ---------- شريط التجربة/الاشتراك ---------- */
function subBar() {
  if (!SUB || SUB.state === 'unlimited') return '<div id="subbar"></div>';
  const s = SUB, left = Math.max(0, s.limit - s.ops);
  let cls = 'info', ic = 'bi-hourglass-split', msg = '', btn = 'اشترك الآن';
  if (s.state === 'trial') { msg = `نسخة تجريبية — المتبقي <b>${left}</b> من ${s.limit} عملية`; if (left <= 3) cls = 'info warnbar'; }
  else if (s.state === 'trial_ended') { cls = 'info badbar'; ic = 'bi-lock-fill'; msg = 'انتهت العمليات التجريبية — اشترك للمتابعة'; }
  else if (s.state === 'expired') { cls = 'info badbar'; ic = 'bi-lock-fill'; msg = `انتهى اشتراكك بتاريخ ${dFull(s.until)}`; btn = 'جدّد الاشتراك'; }
  else { const days = Math.ceil((s.until - Date.now()) / 864e5); if (days > 7) return '<div id="subbar"></div>'; cls = 'info warnbar'; ic = 'bi-clock'; msg = `ينتهي اشتراكك خلال ${days} يوم`; btn = 'جدّد'; }
  return `<div id="subbar" style="padding:14px 14px 0"><div class="${cls}" style="margin:0"><i class="bi ${ic}"></i><span style="flex:1;font-weight:600">${msg}</span><button class="btn s" onclick="showPlans()">${btn}</button></div></div>`;
}
function updSub(sub) { if (sub === undefined) return; SUB = sub; const b = $('#subbar'); if (b) b.outerHTML = subBar(); }

/* ---------- الباقات ---------- */
const planCard = (p, i) => `<div class="plan${i === 0 ? ' first' : ''}"><div><b>${esc(p.name)}</b><div class="sm">${esc(p.note)}</div></div><div class="pr2"><b>${fmt(p.price)}</b> <span class="sm">د.ع</span></div><a class="btn s" style="background:#25d366;text-decoration:none" target="_blank" rel="noopener" href="${waMsg(`مرحباً، أرغب بالاشتراك في باقة «${p.name}» (${fmt(p.price)} د.ع) في منصة تكافل.\nالمؤسسة: ${SUB ? SUB.org : ''}\nالبريد: ${ME ? ME.email : ''}`)}"><i class="bi bi-whatsapp"></i> اشترك</a></div>`;
function plansBody(lead) {
  return `${lead ? `<div class="info badbar" style="margin-top:0"><i class="bi bi-lock-fill"></i><span style="flex:1;font-weight:600">${lead}</span></div>` : ''}<p class="sm" style="margin:0 0 8px">اختر الباقة المناسبة — يتم التفعيل خلال دقائق من تأكيد الدفع عبر واتساب (زين كاش / آسيا حوالة / تحويل مصرفي).</p>${PLANS.map(planCard).join('')}<p class="sm ct" style="margin-bottom:0">جميع الباقات تشمل كل ميزات النظام بلا حدود للعمليات.</p>`;
}
function showPlans(lead, locked) {
  const m = modal('<i class="bi bi-stars"></i> باقات الاشتراك', plansBody(lead));
  if (locked) { const x = m.querySelector('.x'); x.onclick = () => location.reload(); m.dataset.lock = '1'; }
}
// يُستدعى عندما يرفض الخادم الحفظ لانتهاء التجربة/الاشتراك
function paywall(d) {
  if (PAYWALL) return; PAYWALL = true;
  if (d && d.plans) PLANS = d.plans; if (d && d.sub) updSub(d.sub);
  showPlans(d && d.error === 'subscription_expired' ? 'انتهى اشتراكك — لم يتم حفظ آخر عملية. جدّد الاشتراك للمتابعة.' : `انتهت العمليات التجريبية المجانية (${SUB ? SUB.limit : 15} عملية) — لم يتم حفظ آخر عملية. اشترك للمتابعة.`, true);
}

/* ---------- إدارة الاشتراكات (مدير المنصة) ---------- */
let SUBS = null;
async function subsLoad() { try { SUBS = await API('/admin/tenants'); } catch { SUBS = { tenants: [], plans: [] }; } const b = $('#subsbox'); if (b) b.innerHTML = subsRows(); }
const STX = { trial: ['تجريبي', 'w'], trial_ended: ['انتهت التجربة', 'x'], active: ['مشترك', ''], expired: ['منتهي', 'x'] };
function subsRows() {
  if (!SUBS) return '<div class="em">جارٍ التحميل...</div>';
  if (!SUBS.tenants.length) return '<div class="em"><i class="bi bi-inbox"></i>لا توجد مؤسسات مسجّلة بعد</div>';
  return SUBS.tenants.map(t => `<div class="card"><b>${esc(t.org)}</b> <span class="bg ${STX[t.state][1]}">${STX[t.state][0]}</span><div class="sm">${esc(t.name)} · <span dir="ltr">${esc(t.owner)}</span></div><div class="sm">سُجّل: ${dFull(t.created)} · العمليات: ${t.ops}/${t.limit}${t.until ? ` · الاشتراك حتى: ${dFull(t.until)} (${esc(t.plan)})` : ''}</div><div class="tb" style="margin-top:8px;flex-wrap:wrap">${SUBS.plans.map(p => `<button class="btn s" onclick="subAct('${t.id}','${p.id}','${esc(p.name)}')"><i class="bi bi-check2-circle"></i> تفعيل ${esc(p.name)}</button>`).join('')}<button class="btn s o" onclick="subExtra('${t.id}')"><i class="bi bi-plus-circle"></i> تمديد التجربة</button></div></div>`).join('');
}
function subAct(tid, pid, name) { confirmBox(`تفعيل باقة «${esc(name)}» لهذه المؤسسة؟ (بعد استلام الدفع)`, async () => { try { await API('/admin/subscribe', { method: 'POST', body: JSON.stringify({ tid, planId: pid }) }); T('✅ تم التفعيل'); subsLoad(); } catch { T('⚠️ تعذّر التفعيل'); } }, 'تفعيل', 'g'); }
function subExtra(tid) { const n = +prompt('عدد العمليات التجريبية الإضافية:', '15'); if (n > 0) API('/admin/subscribe', { method: 'POST', body: JSON.stringify({ tid, extraOps: n }) }).then(() => { T('✅ تمت الإضافة'); subsLoad(); }).catch(() => T('⚠️ تعذّر التنفيذ')); }
function subsPage() {
  setTimeout(subsLoad, 0);
  return `<h2><i class="bi bi-credit-card-2-front"></i> الاشتراكات والمؤسسات</h2><div class="info"><i class="bi bi-info-circle"></i><span>كل مؤسسة تسجّل تحصل على ${15} عملية مجانية. بعد استلام الدفع عبر واتساب فعّل الباقة من هنا.</span></div><div id="subsbox">${subsRows()}</div>`;
}
