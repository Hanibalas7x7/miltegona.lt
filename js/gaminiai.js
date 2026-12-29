// Gaminių valdymas (/gaminiai/) - "Pridėti", "Gaminiai" (Dažymui / Smėliavimui / Matavimui / Baigti) ir "Šiandien".
// Logika atkartoja Miltegona_Manager programėlę. Visi duomenys eina per Edge Functions su darbuotojo sesija
// (ta pati kaip /darbuotojai/) - anon raktas kliente nenaudojamas.

(function () {
    'use strict';

    const EDGE_FUNCTIONS_URL = 'https://main.miltegona.lt/functions/v1';
    const SESSION_KEY = 'darbuotojai_session';
    const DAY_MS = 86400000;
    const NEW_PRICES_FROM = new Date(2027, 0, 1);
    const REFRESH_AFTER_MS = 30000;

    // Lithuanian is the default; <html lang="en"> (/en/products/) switches every UI text to English
    const IS_EN = document.documentElement.lang === 'en';
    const tr = (lt, en) => (IS_EN ? en : lt);

    // Messages returned by the edge functions are Lithuanian
    const SERVER_EN = {
        'Per daug bandymų. Bandykite vėliau.': 'Too many attempts. Try again later.',
        'Authorization header privalomas': 'Authorization header is required',
        'Netinkama sesija': 'Invalid session',
        'Prieiga neleista': 'Access denied',
        'Trūksta laukų': 'Missing fields',
        'Trūksta gaminio ID': 'Missing product ID',
        'Nėra ką keisti': 'Nothing to change',
        'Pridėkite bent vieną nuotrauką': 'Add at least one photo',
        'Neteisinga nuotrauka': 'Invalid photo',
        'Nuotrauka per didelė': 'Photo is too large',
        'Gaminys nerastas': 'Product not found',
        'Užsakymas nerastas': 'Order not found',
        'Neteisingas telefono numeris': 'Invalid phone number',
        'Neteisingas SMS tipas': 'Invalid SMS type',
        'Neteisinga data': 'Invalid date',
        'Nežinomas veiksmas': 'Unknown action',
        'Serverio klaida': 'Server error',
        'Neteisingas el. paštas arba slaptažodis': 'Incorrect email or password',
        'Vartotojas nerastas': 'User not found',
        'Darbuotojas nerastas': 'Employee not found',
        'El. paštas ir slaptažodis privalomi': 'Email and password are required',
    };
    const serverMsg = (msg) => (IS_EN ? (SERVER_EN[msg] || (/^Daugiausiai \d+ nuotrauk/.test(msg) ? msg.replace(/^Daugiausiai (\d+) nuotrauk\w*/, 'At most $1 photos') : msg)) : msg);

    const CATEGORIES = [
        { key: 'sandblasted_tag', label: tr('Dažymui', 'To paint'), empty: tr('Nėra gaminių, kuriuos reikia dažyti', 'No products to paint'), action: tr('Nudažytas', 'Painted'), actionCls: 'blue', act: 'paint' },
        { key: 'need_painting_tag', label: tr('Smėliavimui', 'To sandblast'), empty: tr('Nėra gaminių, kuriuos reikia smėliuoti', 'No products to sandblast'), action: tr('Nusmėliuotas', 'Sandblasted'), actionCls: 'orange', act: 'sand' },
        { key: 'painted_tag', label: tr('Matavimui', 'To measure'), empty: tr('Nėra nudažytų gaminių', 'No painted products'), action: tr('Matuojam', 'Measure'), actionCls: 'green', act: 'measure' },
        { key: 'measured_tag', label: tr('Baigti', 'Finished'), empty: tr('Nėra baigtų gaminių', 'No finished products') },
    ];
    const VIEW_TITLES = { add: tr('Pridėti gaminį', 'Add product'), products: tr('Gaminiai', 'Products'), today: tr('Šiandien', 'Today') };
    // Stored values (used in the measurement text and price parsing) stay Lithuanian
    const MEASURE_TYPES = ['Tuščias', 'Viena pusė', 'Abipusis'];
    const MEASURE_TYPE_LABELS = { 'Tuščias': tr('Tuščias', 'Empty'), 'Viena pusė': tr('Viena pusė', 'One side'), 'Abipusis': tr('Abipusis', 'Both sides') };

    function newAddForm() {
        return { smeliavimas: false, gruntavimas: false, useDate: false, date: '', spalva: '', klientas: '', pastabos: '', sendSms: true, pickedClient: null };
    }

    const state = {
        user: null,
        images: [],
        settings: {},
        paints: [],
        paintsLoaded: false,
        view: 'products',
        category: 'sandblasted_tag',
        search: '',
        loading: false,
        loadedAt: 0,
        clients: null,
        addForm: newAddForm(),
        addPhotos: [],
        submitting: false,
    };

    const $ = (sel, root = document) => root.querySelector(sel);

    // SVG icons: text symbols such as ✕ ☐ ＋ are missing from some phone fonts and render as empty boxes
    const ICON_PATHS = {
        x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
        plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
        square: '<rect x="3" y="3" width="18" height="18" rx="3"/>',
        checkSquare: '<rect x="3" y="3" width="18" height="18" rx="3"/><polyline points="7 12.5 10.5 16 17 8.5"/>',
    };
    const icon = (name, size = 18) => `<svg class="svg-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name]}</svg>`;

    // ---------- helpers ----------
    function esc(value) {
        return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    const isTrue = (v) => v === true || v === 'true' || v === 1;
    const hasContent = (v) => v !== null && v !== undefined && String(v).trim() !== '';
    const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const pad = (n) => String(n).padStart(2, '0');

    function parseDate(value) {
        if (!value) return null;
        const d = new Date(value);
        return isNaN(d.getTime()) ? null : d;
    }
    function formatDate(value) {
        const d = parseDate(value);
        return d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : 'N/A';
    }
    function imageUrls(img) {
        return String(img.image_url || '').split('|').map((u) => u.trim()).filter(Boolean);
    }
    function findImage(id) {
        return state.images.find((i) => String(i.id) === String(id));
    }
    function toast(message, isError = false) {
        const el = $('#toast');
        el.textContent = message;
        el.classList.toggle('error', isError);
        el.classList.add('show');
        clearTimeout(toast.timer);
        toast.timer = setTimeout(() => el.classList.remove('show'), isError ? 4500 : 2800);
    }

    // ---------- API ----------
    async function api(action, payload = {}) {
        const token = localStorage.getItem(SESSION_KEY);
        let res;
        try {
            res = await fetch(`${EDGE_FUNCTIONS_URL}/darbuotojai-gaminiai`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ action, ...payload }),
            });
        } catch (e) {
            throw new Error(tr('Nepavyko prisijungti prie serverio', 'Could not connect to the server'));
        }
        let data = {};
        try { data = await res.json(); } catch (e) { /* non-JSON error body */ }
        if (!res.ok) {
            if (res.status === 401) {
                logout(tr('Sesija baigėsi, prisijunkite iš naujo', 'Session expired, please sign in again'));
            }
            const err = new Error(serverMsg(data.error || 'Serverio klaida'));
            err.status = res.status;
            throw err;
        }
        return data;
    }

    // ---------- Auth ----------
    function showLogin(message) {
        $('#app').hidden = true;
        $('#login-screen').hidden = false;
        const box = $('#login-error');
        box.hidden = !message;
        box.textContent = message || '';
    }
    function showApp() {
        $('#login-screen').hidden = true;
        $('#app').hidden = false;
        $('#user-name').textContent = state.user ? state.user.vardas : '';
        setView(state.view);
        loadData();
        ensureClients();
    }
    function logout(message) {
        localStorage.removeItem(SESSION_KEY);
        state.user = null;
        document.getElementById('modal-root').innerHTML = '';
        document.body.classList.remove('modal-open');
        showLogin(message);
    }

    async function checkSession() {
        const token = localStorage.getItem(SESSION_KEY);
        if (!token) return showLogin();
        try {
            const res = await fetch(`${EDGE_FUNCTIONS_URL}/darbuotojai-validate-session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            });
            const data = await res.json();
            if (res.ok && data.user) {
                state.user = data.user;
                showApp();
            } else {
                localStorage.removeItem(SESSION_KEY);
                showLogin();
            }
        } catch (e) {
            showLogin(tr('Nepavyko patikrinti sesijos. Bandykite vėliau.', 'Could not verify the session. Please try again later.'));
        }
    }

    async function handleLogin(e) {
        e.preventDefault();
        const btn = $('#login-btn');
        const email = $('#email').value.trim().toLowerCase();
        const password = $('#password').value;
        if (!email || !password) return showLogin(tr('Įveskite el. paštą ir slaptažodį', 'Enter your email and password'));

        btn.disabled = true;
        try {
            const res = await fetch(`${EDGE_FUNCTIONS_URL}/darbuotojai-login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password }),
            });
            const data = await res.json();
            if (!res.ok) return showLogin(serverMsg(data.error || tr('Prisijungimo klaida', 'Sign-in error')));
            localStorage.setItem(SESSION_KEY, data.sessionToken);
            state.user = data.user;
            $('#password').value = '';
            showApp();
        } catch (err) {
            showLogin(tr('Įvyko klaida. Bandykite vėliau.', 'An error occurred. Please try again later.'));
        } finally {
            btn.disabled = false;
        }
    }

    // ---------- Data ----------
    async function loadData({ silent = false } = {}) {
        if (state.loading) return;
        state.loading = true;
        $('#refresh-btn').classList.add('spin');
        if (!silent && state.images.length === 0) renderView();
        try {
            const data = await api('list');
            state.images = data.images || [];
            state.settings = data.settings || {};
            state.paints = data.paints || [];
            state.paintsLoaded = Array.isArray(data.paints);
            state.loadedAt = Date.now();
        } catch (e) {
            if (e.status !== 401) toast(e.message, true);
        } finally {
            state.loading = false;
            $('#refresh-btn').classList.remove('spin');
            refreshView();
        }
    }

    function ensureClients() {
        if (!state.clientsPromise) {
            state.clientsPromise = api('clients')
                .then((d) => { state.clients = d.clients || []; })
                .catch(() => { state.clientsPromise = null; });
        }
        return state.clientsPromise;
    }

    // ---------- Workflow logic (port from Miltegona_Manager gallery_screen.dart) ----------
    function isSandReady(img) { return isTrue(img.smeliavimas) && !isTrue(img.sandblasted_tag); }

    function isPaintReady(img) {
        const smeliavimas = isTrue(img.smeliavimas);
        if (isTrue(img.painted_tag) || isTrue(img.measured_tag)) return false;
        const cond1 = smeliavimas && isTrue(img.sandblasted_tag);
        const cond2 = !smeliavimas && isTrue(img.need_painting_tag);
        const cond3 = isTrue(img.gruntavimas) && !smeliavimas;
        return cond1 || cond2 || cond3;
    }

    function imagesForCategory(key) {
        return state.images.filter((img) => {
            switch (key) {
                case 'need_painting_tag': return isSandReady(img);
                case 'sandblasted_tag': return isPaintReady(img);
                case 'painted_tag': return isTrue(img.painted_tag) && !isTrue(img.measured_tag);
                case 'measured_tag':
                    return isTrue(img.measured_tag) && !(isTrue(img.paid_tag) && isTrue(img.delivered_tag));
                default: return false;
            }
        });
    }

    function todayImages() {
        const now = new Date();
        return state.images.filter((img) => {
            const forToday = isTrue(img.do_today_tag);
            let dueToday = false;
            if (img.completion_date) {
                if (forToday) {
                    dueToday = true;
                } else {
                    const target = parseDate(img.completion_date);
                    dueToday = !!target && target < new Date(now.getTime() + DAY_MS);
                }
            }
            if (!forToday && !dueToday) return false;
            return isSandReady(img) || isPaintReady(img);
        });
    }

    function cardCategory(img) {
        if (isSandReady(img)) return 'need_painting_tag';
        if (isPaintReady(img)) return 'sandblasted_tag';
        return 'visi';
    }

    function matchesSearch(img, query) {
        const q = norm(query);
        if (!q) return true;
        return ['klientas', 'spalva_ir_pavirsuis', 'unique_code', 'pastabos']
            .some((f) => norm(img[f]).includes(q));
    }

    function daysValue(img, catKey) {
        const upload = parseDate(img.upload_date);
        if (!upload) return 0;
        const now = new Date();
        if (catKey === 'painted_tag' && isTrue(img.painted_tag)) {
            const painted = parseDate(img.painted_date);
            return Math.trunc(((painted || now) - upload) / DAY_MS);
        }
        if (img.completion_date) {
            const target = parseDate(img.completion_date);
            return target ? Math.trunc((target - now) / DAY_MS) : Math.trunc((now - upload) / DAY_MS);
        }
        return Math.trunc((now - upload) / DAY_MS);
    }
    function daysText(img, catKey) {
        const days = daysValue(img, catKey);
        if (img.completion_date) {
            if (days > 0) return tr(`Liko: ${days} d.`, `Left: ${days} d.`);
            if (days === 0) return tr('Šiandien', 'Today');
            return tr(`Vėluoja: ${Math.abs(days)} d.`, `Overdue: ${Math.abs(days)} d.`);
        }
        return tr(`Dienos: ${days}`, `Days: ${days}`);
    }
    function daysClass(img, catKey) {
        if (!img.completion_date) return 'days-late';
        const days = daysValue(img, catKey);
        return days > 0 ? 'days-ok' : days === 0 ? 'days-today' : 'days-late';
    }

    // ---------- Pricing (port from Manager) ----------
    function setting(key) {
        const v = parseFloat(state.settings[key]);
        return isNaN(v) ? null : v;
    }
    function priceFor(img, process) {
        const uploaded = parseDate(img.upload_date) || new Date();
        const newPrices = uploaded >= NEW_PRICES_FROM;
        return (newPrices ? setting(`${process}_price_2027`) : null) ?? setting(`${process}_price`) ?? 0;
    }
    function weightMultiplier(kg) {
        const t = (n, d) => setting(`weight_tier${n}_threshold`) ?? d;
        const p = (n, d) => setting(`weight_tier${n}_percent`) ?? d;
        if (kg >= t(3, 100)) return 1 + p(3, 20) / 100;
        if (kg >= t(2, 50)) return 1 + p(2, 15) / 100;
        if (kg > t(1, 30)) return 1 + p(1, 10) / 100;
        return 1;
    }
    function calcPrice(img, text) {
        const hasSanding = isTrue(img.smeliavimas);
        const hasPriming = isTrue(img.gruntavimas);
        const hasPainting = hasContent(img.spalva_ir_pavirsuis);
        if (!hasSanding && !hasPriming && !hasPainting) return 0;

        let total = 0;
        for (const line of String(text || '').split('\n').filter((l) => l.trim())) {
            const wasPainted = line.includes('[Buvo dažytas]');
            const weightMatch = line.match(/\{Svoris:\s*([\d.,]+)\s*kg\}/);
            const weightKg = weightMatch ? (parseFloat(weightMatch[1].replace(',', '.')) || 0) : 0;
            const mult = weightMultiplier(weightKg);

            const clean = line
                .replace(/\s*\[Buvo dažytas\]/g, '')
                .replace(/\s*\{Svoris:[^}]*\}/g, '')
                .replace(/\s*\{Pastabos:[^}]*\}/g, '')
                .trim();
            const m = clean.match(/(\d+)vnt\s+(\d+(?:\*\d+)*)\s*cm\s*\(([^)]+)\)/);
            if (!m) continue;

            const quantity = parseInt(m[1], 10) || 1;
            const dims = m[2].split('*');
            const height = (parseFloat(dims[0]) || 0) / 100;
            const length = (parseFloat(dims[1]) || 0) / 100;
            const depth = dims.length > 2 ? (parseFloat(dims[2]) || 0) : 0;

            let area = 0;
            if (m[3] === 'Tuščias') area = height * length;
            else if (m[3] === 'Viena pusė') area = height * length * 1.5;
            else if (m[3] === 'Abipusis') area = height * length * 2;

            if (depth > 100) area *= 3;
            else if (depth > 70) area *= 2;

            if (hasSanding) {
                let cost = quantity * area * priceFor(img, 'sandblasting');
                if (wasPainted) cost *= 2;
                total += cost * mult;
            }
            if (hasPriming) total += quantity * area * priceFor(img, 'priming') * mult;
            if (hasPainting) total += quantity * area * priceFor(img, 'painting') * mult;
        }

        const min = setting('minimum_charge');
        if (total > 0 && min !== null && total < min) return min;
        return total;
    }

    // ---------- Paint stock (port from Miltegona_Manager gallery_screen.dart) ----------
    // Title like "9005sm Pulverit 4.5kg": RAL code + surface/gloss abbreviation + manufacturer + quantity
    function paintTitle(p) {
        let code = String(p.spalva ?? '').trim().toUpperCase();
        if (code.startsWith('RAL')) code = code.replace('RAL', '').replace(/ /g, '');
        const surface = String(p.pavirsus ?? '').toLowerCase().trim();
        const gloss = String(p.blizgumas ?? '').toLowerCase().trim();

        let abbr = '';
        if (surface === 'apelsinas') abbr = 'ap';
        else if (surface === 'smėlis') abbr = 'sm';
        else if (surface === 'hammer') abbr = 'hm';
        else if (surface === 'smooth') {
            if (gloss.includes('glossy') || gloss.includes('high gloss') || gloss.includes('semigloss') || gloss.startsWith('gloss ')) abbr = 'bl';
            else if (gloss.includes('matt') || gloss.includes('ultramatt') || gloss.includes('semimatt')) abbr = 'mt';
        }

        const manufacturer = String(p.gamintojas ?? '').trim();
        const quantity = String(p.kiekis ?? '0');
        let result = code + abbr;
        if (manufacturer) result += (result ? ' ' : '') + manufacturer;
        if (quantity) result += (result ? ' ' : '') + `${quantity.replace(/kg+/g, '')}kg`;
        return result;
    }

    // "9005sm" or "9016bl 5010ap 9006mt" -> ["9005sm", ...] (4 digits + 2 letters)
    function parseColorCodes(text) {
        const codes = [];
        for (const part of String(text || '').split(' ')) {
            const m = part.trim().match(/(\d{4}[a-zA-Z]{2})/);
            if (m) codes.push(m[1]);
        }
        return codes;
    }

    function hasEnoughQuantity(p) {
        const qty = parseFloat(String(p.kiekis ?? '').replace(/[^\d.,]/g, '').replace(',', '.'));
        return !isNaN(qty) && qty > 5;
    }

    function matchingPaints(colorText) {
        const found = [];
        for (const code of parseColorCodes(colorText)) {
            for (const p of state.paints) {
                if (paintTitle(p).toLowerCase().startsWith(code.toLowerCase())) found.push(p);
            }
        }
        return found;
    }

    // Blue box: paints in stock with more than 5 kg; red box when none / not enough
    function paintsBoxHtml(colorText, maxLines = Infinity) {
        if (!state.paintsLoaded || !hasContent(colorText)) return '';
        const all = matchingPaints(colorText);
        if (!all.length) return `<div class="paints-box none"><div>${tr('Neturime', 'Not in stock')}</div></div>`;
        const enough = all.filter(hasEnoughQuantity);
        if (!enough.length) return `<div class="paints-box none"><div>${tr('Mažiau, nei 5kg', 'Less than 5 kg')}</div></div>`;

        const line = (p) => `<div>${esc(`${p.ml_kodas ? p.ml_kodas + ' ' : ''}${paintTitle(p)}`)}</div>`;
        const shown = enough.slice(0, maxLines).map(line).join('');
        const more = enough.length > maxLines ? `<div>+${enough.length - maxLines}</div>` : '';
        return `<div class="paints-box">${shown}${more}</div>`;
    }

    // ---------- Modals ----------
    function openModal({ title, body, buttons = [], dismissOnBackdrop = false }) {
        const root = $('#modal-root');
        const backdrop = document.createElement('div');
        backdrop.className = 'modal-backdrop';
        backdrop.innerHTML = `
            <div class="modal" role="dialog" aria-modal="true">
                <div class="modal-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close aria-label="${tr('Uždaryti', 'Close')}">${icon('x', 22)}</button></div>
                <div class="modal-body">${body}</div>
                ${buttons.length ? '<div class="modal-foot"></div>' : ''}
            </div>`;
        root.appendChild(backdrop);
        document.body.classList.add('modal-open');

        let resolve;
        const result = new Promise((r) => { resolve = r; });
        const close = (value = null) => {
            backdrop.remove();
            if (!root.children.length) document.body.classList.remove('modal-open');
            resolve(value);
        };

        const foot = $('.modal-foot', backdrop);
        buttons.forEach((b) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn ${b.cls || ''}`;
            btn.textContent = b.label;
            btn.addEventListener('click', async () => {
                if (b.onClick) {
                    const keepOpen = (await b.onClick(backdrop)) === false;
                    if (keepOpen) return;
                }
                close(b.value === undefined ? true : b.value);
            });
            foot.appendChild(btn);
        });
        $('[data-close]', backdrop).addEventListener('click', () => close(null));
        if (dismissOnBackdrop) {
            backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(null); });
        }
        return { el: backdrop, close, result };
    }

    function confirmDialog(title, text) {
        return openModal({
            title,
            body: `<p>${esc(text)}</p>`,
            buttons: [
                { label: tr('Ne', 'No'), value: false },
                { label: tr('Taip', 'Yes'), cls: 'btn-primary', value: true },
            ],
        }).result.then((v) => v === true);
    }

    // ---------- SMS (queued in gate_commands; the gate device sends the actual SMS) ----------
    // Same rules as GateControlService in Miltegona_Manager
    function normalizeMobile(raw) {
        const phone = String(raw || '').replace(/[^\d+]/g, '');
        if (!phone) return null;
        if (phone.startsWith('+')) return /^\+\d{8,15}$/.test(phone) ? phone : null;
        if (phone.startsWith('370') && phone.length === 11) return `+${phone}`;
        if (/^06\d{7}$/.test(phone)) return phone;
        if (/^6\d{7}$/.test(phone)) return `0${phone}`;
        return null;
    }

    function extractPhoneFromKlientas(text) {
        if (!text) return null;
        const paren = String(text).match(/\(([+\d\s]+)\)/);
        if (paren) {
            const candidate = normalizeMobile(paren[1]);
            if (candidate) return candidate;
        }
        // The real phone is appended last; earlier digit runs are usually the company number
        const runs = String(text).match(/\+?\d+/g) || [];
        for (const run of runs.reverse()) {
            const candidate = normalizeMobile(run);
            if (candidate) return candidate;
        }
        return null;
    }

    async function maybeSendReadyForPickupSms(img) {
        if (!img.unique_code) return;
        let phone = extractPhoneFromKlientas(img.klientas);
        if (!phone) {
            try { phone = (await api('order_phone', { orderCode: img.unique_code })).phone; } catch (e) { /* ask manually */ }
        }
        const modal = openModal({
            title: tr('Siųsti SMS?', 'Send SMS?'),
            body: `<p style="margin-bottom:12px">${phone
                ? tr('Ar siųsti klientui SMS, kad gaminys paruoštas atsiimti?', 'Send the customer an SMS that the product is ready for pickup?')
                : tr('Nepavyko automatiškai rasti kliento telefono numerio. Jei norite siųsti SMS, įveskite jį čia:', 'The customer phone number could not be found automatically. To send an SMS, enter it here:')}</p>
                <div class="field"><label for="sms-phone">${tr('Telefono numeris', 'Phone number')}</label>
                <input class="input" id="sms-phone" type="tel" inputmode="tel" placeholder="${tr('06xxxxxxx arba +<šalies kodas>xxxxxxx', '06xxxxxxx or +<country code>xxxxxxx')}" value="${esc(phone || '')}"></div>`,
            buttons: [
                { label: tr('Ne', 'No'), value: null },
                {
                    label: tr('Taip', 'Yes'), cls: 'btn-primary',
                    onClick: (el) => {
                        modal.value = $('#sms-phone', el).value.trim();
                        if (!modal.value) { toast(tr('Įveskite telefono numerį', 'Enter a phone number'), true); return false; }
                        if (!normalizeMobile(modal.value)) { toast(tr('Neteisingas telefono numeris', 'Invalid phone number'), true); return false; }
                    },
                    value: undefined,
                },
            ],
        });
        if ((await modal.result) === null) return;
        try {
            await api('send_sms', { orderCode: img.unique_code, phoneNumber: modal.value, smsType: 'ready_for_pickup' });
            toast(tr('SMS užklausa išsiųsta', 'SMS request sent'));
        } catch (e) {
            if (e.status !== 401) toast(`${tr('SMS nepavyko', 'SMS failed')}: ${e.message}`, true);
        }
    }

    // ---------- Updating ----------
    async function updateImage(img, fields) {
        const before = {};
        [...Object.keys(fields), 'painted_date'].forEach((k) => { before[k] = img[k]; });

        Object.assign(img, fields);
        if (fields.painted_tag === true) img.painted_date = new Date().toISOString();
        refreshView();
        try {
            const res = await api('update', { id: img.id, fields });
            Object.assign(img, res.image);
            refreshView();
            return true;
        } catch (e) {
            Object.assign(img, before);
            refreshView();
            if (e.status !== 401) toast(e.message, true);
            return false;
        }
    }

    async function markSanded(img) {
        const needsPainting = isTrue(img.gruntavimas) || hasContent(img.spalva_ir_pavirsuis);
        const text = needsPainting
            ? tr('Ar tikrai šis gaminys nusmėliuotas ir gali eiti į dažymą?', 'Is this product really sandblasted and ready for painting?')
            : tr('Ar tikrai šis gaminys nusmėliuotas ir gali eiti į matavimą? (Dažymo nereikia)', 'Is this product really sandblasted and ready for measuring? (No painting needed)');
        if (!(await confirmDialog(tr('Patvirtinti', 'Confirm'), text))) return;
        const fields = needsPainting ? { sandblasted_tag: true } : { sandblasted_tag: true, painted_tag: true };
        if (await updateImage(img, fields)) {
            toast(needsPainting
                ? tr('Gaminys perkeltas į dažymo kategoriją', 'Product moved to the painting category')
                : tr('Gaminys perkeltas į matavimo kategoriją (dažymo nereikia)', 'Product moved to the measuring category (no painting needed)'));
            if (!needsPainting) await maybeSendReadyForPickupSms(img);
        }
    }

    async function markPainted(img) {
        if (!(await confirmDialog(tr('Patvirtinti', 'Confirm'), tr('Ar tikrai šis gaminys nudažytas?', 'Is this product really painted?')))) return;
        if (await updateImage(img, { painted_tag: true })) {
            toast(tr('Gaminys perkeltas į nudažytų kategoriją', 'Product moved to the painted category'));
            await maybeSendReadyForPickupSms(img);
        }
    }

    // ---------- Measurements ----------
    function finishedMessage(img, text, setMeasured) {
        const price = calcPrice(img, text);
        let msg = setMeasured
            ? tr('Gaminys užbaigtas ir perkeltas į baigtų kategoriją', 'Product finished and moved to the finished category')
            : tr('Matmenys išsaugoti', 'Dimensions saved');
        if (price > 0) msg += `\n${tr('Apskaičiuota kaina', 'Calculated price')}: €${price.toFixed(2)}`;
        return msg;
    }

    async function markFinished(img, { setMeasured }) {
        const modal = openModal({
            title: tr('Užbaigti gaminį', 'Finish product'),
            body: `<div class="field"><label for="dims-text">${tr('Įveskite gaminio matmenis:', 'Enter the product dimensions:')}</label>
                   <textarea class="textarea" id="dims-text" rows="3" placeholder="${tr('Gaminio matmenys', 'Product dimensions')}">${esc(img.matmenys || '')}</textarea></div>
                   <button type="button" class="btn btn-block" id="dims-advanced" style="color:#fb923c">${tr('Detaliau su kainos skaičiavimu', 'Detailed, with price calculation')}</button>`,
            buttons: [
                { label: tr('Atšaukti', 'Cancel'), value: null },
                {
                    label: tr('Patvirtinti', 'Confirm'), cls: 'btn-primary',
                    onClick: (el) => {
                        const text = $('#dims-text', el).value.trim();
                        if (setMeasured && !text) { toast(tr('Įveskite matmenis', 'Enter the dimensions'), true); return false; }
                        modal.value = text;
                    },
                    value: undefined,
                },
            ],
        });
        $('#dims-advanced', modal.el).addEventListener('click', () => {
            modal.close('advanced');
        });
        const outcome = await modal.result;
        if (outcome === null) return;
        if (outcome === 'advanced') return showMeasurementEditor(img, { setMeasured });

        const fields = setMeasured ? { matmenys: modal.value, measured_tag: true } : { matmenys: modal.value };
        if (await updateImage(img, fields)) toast(finishedMessage(img, modal.value, setMeasured));
    }

    function parseMeasurementRows(text) {
        const rows = [];
        for (const line of String(text || '').split('\n').filter((l) => l.trim())) {
            const row = { qty: '1', h: '', l: '', d: '', type: 'Tuščias', weight: '', notes: '', painted: line.includes('[Buvo dažytas]') };
            const weight = line.match(/\{Svoris:\s*([\d.,]+)\s*kg\}/);
            if (weight) row.weight = weight[1].replace(',', '.');
            const notes = line.match(/\{Pastabos:\s*([^}]*)\}/);
            if (notes) row.notes = notes[1].trim();
            const clean = line
                .replace(/\s*\[Buvo dažytas\]/g, '')
                .replace(/\s*\{Svoris:[^}]*\}/g, '')
                .replace(/\s*\{Pastabos:[^}]*\}/g, '')
                .trim();
            const m = clean.match(/(\d+)vnt\s+(\d+(?:\*\d+)*)\s*cm\s*\(([^)]+)\)/);
            if (m) {
                row.qty = m[1];
                row.type = m[3];
                const dims = m[2].split('*');
                row.h = dims[0] || '';
                row.l = dims[1] || '';
                row.d = dims[2] || '';
            } else {
                row.h = clean;
            }
            rows.push(row);
        }
        return rows;
    }

    function buildMeasurementText(rows) {
        const lines = [];
        for (const r of rows) {
            const dims = [r.h, r.l, r.d].map((v) => String(v).trim()).filter(Boolean);
            if (!dims.length) continue;
            let line = `${String(r.qty).trim() || '1'}vnt ${dims.join('*')} cm (${r.type})`;
            if (r.painted) line += ' [Buvo dažytas]';
            if (String(r.weight).trim()) line += ` {Svoris: ${String(r.weight).trim()}kg}`;
            if (String(r.notes).trim()) line += ` {Pastabos: ${String(r.notes).trim()}}`;
            lines.push(line);
        }
        return lines.join('\n');
    }

    function showMeasurementEditor(img, { setMeasured }) {
        let rows = parseMeasurementRows(img.matmenys);
        if (!rows.length) rows.push({ qty: '1', h: '', l: '', d: '', type: 'Tuščias', weight: '', notes: '', painted: false });
        const hasSanding = isTrue(img.smeliavimas);

        const rowHtml = (r, i) => `
            <div class="m-row" data-i="${i}">
                <div class="m-head"><span>${tr('Matmuo', 'Item')} ${i + 1}</span>${rows.length > 1 ? `<button type="button" class="icon-btn" data-rm aria-label="${tr('Šalinti', 'Remove')}">🗑</button>` : ''}</div>
                <div class="m-grid">
                    <div class="field"><label>${tr('Vnt.', 'Qty')}</label><input class="input" data-f="qty" type="number" inputmode="numeric" min="1" step="1" value="${esc(r.qty)}"></div>
                    <div class="field"><label>${tr('Aukštis', 'Height')}</label><input class="input" data-f="h" type="number" inputmode="numeric" min="0" step="1" value="${esc(r.h)}"></div>
                    <div class="field"><label>${tr('Ilgis', 'Length')}</label><input class="input" data-f="l" type="number" inputmode="numeric" min="0" step="1" value="${esc(r.l)}"></div>
                    <div class="field"><label>${tr('Gylis', 'Depth')}</label><input class="input" data-f="d" type="number" inputmode="numeric" min="0" step="1" value="${esc(r.d)}"></div>
                </div>
                <div class="m-grid" style="grid-template-columns:1fr 1fr">
                    <div class="field"><label>${tr('Tipas', 'Type')}</label><select class="select" data-f="type">${MEASURE_TYPES.map((t) => `<option value="${t}" ${t === r.type ? 'selected' : ''}>${MEASURE_TYPE_LABELS[t]}</option>`).join('')}</select></div>
                    <div class="field"><label>${tr('Svoris (kg)', 'Weight (kg)')}</label><input class="input" data-f="weight" type="number" inputmode="decimal" min="0" step="any" value="${esc(r.weight)}"></div>
                </div>
                ${hasSanding ? `<label class="check"><input type="checkbox" data-f="painted" ${r.painted ? 'checked' : ''}>${tr('Buvo dažytas (smėliavimas 2x)', 'Previously painted (sandblasting 2x)')}</label>` : ''}
                <div class="field" style="margin:0"><label>${tr('Pastabos', 'Notes')}</label><input class="input" data-f="notes" type="text" value="${esc(r.notes)}"></div>
            </div>`;

        const bodyHtml = () => `<div id="m-rows">${rows.map(rowHtml).join('')}</div>
            <button type="button" class="btn btn-block" id="m-add">${icon('plus', 16)} ${tr('Pridėti matmenį', 'Add item')}</button>
            <div class="price-box" id="m-price" hidden></div>`;

        const modal = openModal({
            title: tr('Detalūs gaminio matmenys', 'Detailed product dimensions'),
            body: bodyHtml(),
            buttons: [
                { label: tr('Atšaukti', 'Cancel'), value: null },
                {
                    label: tr('Išsaugoti', 'Save'), cls: 'btn-primary',
                    onClick: () => {
                        const text = buildMeasurementText(rows);
                        if (!text) { toast(tr('Įveskite bent vieną matmenį', 'Enter at least one dimension'), true); return false; }
                        modal.value = text;
                    },
                    value: undefined,
                },
            ],
        });

        const updatePrice = () => {
            const box = $('#m-price', modal.el);
            const price = calcPrice(img, buildMeasurementText(rows));
            box.hidden = price <= 0;
            box.textContent = `${tr('Apskaičiuota kaina', 'Calculated price')}: €${price.toFixed(2)}`;
        };
        const rerender = () => {
            $('.modal-body', modal.el).innerHTML = bodyHtml();
            updatePrice();
        };

        modal.el.addEventListener('input', (e) => {
            const f = e.target.dataset.f;
            const rowEl = e.target.closest('.m-row');
            if (!f || !rowEl) return;
            rows[+rowEl.dataset.i][f] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
            updatePrice();
        });
        modal.el.addEventListener('click', (e) => {
            if (e.target.closest('#m-add')) {
                rows.push({ qty: '1', h: '', l: '', d: '', type: 'Tuščias', weight: '', notes: '', painted: false });
                rerender();
            }
            const rm = e.target.closest('[data-rm]');
            if (rm) {
                rows.splice(+rm.closest('.m-row').dataset.i, 1);
                rerender();
            }
        });
        updatePrice();

        modal.result.then(async (ok) => {
            if (ok === null) return;
            const fields = setMeasured ? { matmenys: modal.value, measured_tag: true } : { matmenys: modal.value };
            if (await updateImage(img, fields)) {
                const price = calcPrice(img, modal.value);
                let msg = tr('Detalūs matmenys išsaugoti', 'Detailed dimensions saved') + (setMeasured ? tr(' ir gaminys užbaigtas', ' and product finished') : '');
                if (price > 0) msg += `\n${tr('Apskaičiuota kaina', 'Calculated price')}: €${price.toFixed(2)}`;
                toast(msg);
            }
        });
    }

    // Stored measurement text keeps the Lithuanian format (shared with Miltegona_Manager); translate it only for display
    function displayDims(text) {
        const s = String(text ?? '');
        if (!IS_EN) return s;
        return s
            .replace(/(\d+)vnt/g, '$1 pcs')
            .replace(/\(Tuščias\)/g, '(Empty)')
            .replace(/\(Viena pusė\)/g, '(One side)')
            .replace(/\(Abipusis\)/g, '(Both sides)')
            .replace(/\[Buvo dažytas\]/g, '[Previously painted]')
            .replace(/\{Svoris:/g, '{Weight:')
            .replace(/\{Pastabos:/g, '{Notes:');
    }

    // ---------- Cards ----------
    function cardHtml(img, catKey) {
        const urls = imageUrls(img);
        const showToday = catKey === 'sandblasted_tag' || catKey === 'need_painting_tag';
        const category = CATEGORIES.find((c) => c.key === catKey);
        const price = hasContent(img.matmenys) ? calcPrice(img, img.matmenys) : 0;
        const tags = [];
        if (isTrue(img.smeliavimas)) tags.push(`<span class="tag-sm">✔ ${tr('Smėl.', 'Sandbl.')}</span>`);
        if (isTrue(img.gruntavimas)) tags.push(`<span class="tag-gr">✔ ${tr('Grunt.', 'Prime')}</span>`);
        if (isTrue(img.delivered_tag)) tags.push(`<span class="tag-del">🚚 ${tr('Atid.', 'Deliv.')}</span>`);
        if (isTrue(img.paid_tag)) tags.push(`<span class="tag-paid">€ ${tr('Apm.', 'Paid')}</span>`);
        if (img.completion_date) tags.push(`<span class="tag-term">📅 ${tr('Terminas', 'Deadline')}</span>`);

        return `
        <article class="card" data-id="${esc(img.id)}">
            <div class="card-main" data-act="details" data-id="${esc(img.id)}">
                <div class="card-img">
                    ${urls[0] ? `<img src="${esc(urls[0])}" alt="" loading="lazy">` : ''}
                    ${urls.length > 1 ? `<span class="photo-count">${urls.length} ${tr('nuotr.', 'photos')}</span>` : ''}
                    ${showToday ? `<button type="button" class="today-toggle ${isTrue(img.do_today_tag) ? 'on' : ''}" data-act="today" data-id="${esc(img.id)}" aria-label="${tr('Daryti šiandien', 'Do today')}">${icon(isTrue(img.do_today_tag) ? 'checkSquare' : 'square', 24)}</button>` : ''}
                </div>
                <div class="card-info">
                    ${tags.length ? `<div class="tags">${tags.join('')}</div>` : ''}
                    ${hasContent(img.spalva_ir_pavirsuis) ? `<div class="line color"><span class="ico">🎨</span><span>${esc(img.spalva_ir_pavirsuis)}</span></div>${showToday ? paintsBoxHtml(img.spalva_ir_pavirsuis, 2) : ''}` : ''}
                    ${hasContent(img.pastabos) ? `<div class="line note"><span class="ico">📝</span><span class="clamp-1">${esc(img.pastabos)}</span></div>` : ''}
                    ${hasContent(img.matmenys) ? `<div class="line dims"><span class="ico">📏</span><span class="clamp-2">${esc(displayDims(img.matmenys))}</span></div>` : ''}
                    ${price > 0 ? `<div class="line price"><span class="ico">€</span><span>${tr('Kaina', 'Price')}: €${price.toFixed(2)}</span></div>` : ''}
                    ${hasContent(img.klientas) ? `<div class="line client"><span class="ico">👤</span><span>${esc(img.klientas)}</span></div>` : ''}
                    <div class="date-row"><span>${esc(formatDate(img.upload_date))}</span><span class="${daysClass(img, catKey)}">${esc(daysText(img, catKey))}</span></div>
                    ${img.unique_code ? `<div class="line code"><span class="ico">🔖</span><span>${tr('Kodas', 'Code')}: ${esc(img.unique_code)}</span></div>` : ''}
                </div>
            </div>
            ${category && category.action ? `<button type="button" class="card-action ${category.actionCls}" data-act="${category.act}" data-id="${esc(img.id)}">${icon('square', 15)}<span>${esc(category.action)}</span></button>` : ''}
        </article>`;
    }

    function emptyHtml(icon, text) {
        return `<div class="empty"><div class="big">${icon}</div><p>${esc(text)}</p></div>`;
    }

    // ---------- Views ----------
    function setView(view) {
        state.view = view;
        document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
        $('#view-title').textContent = VIEW_TITLES[view];
        window.scrollTo(0, 0);
        renderView();
    }

    function updateTodayBadge() {
        const badge = $('#today-badge');
        const count = todayImages().length;
        badge.hidden = count === 0;
        badge.textContent = count;
    }

    // Re-renders data-driven views without touching the add form
    function refreshView() {
        updateTodayBadge();
        if (state.view === 'products') renderProducts();
        else if (state.view === 'today') renderToday();
    }

    function renderView() {
        if (state.view === 'add') renderAdd();
        else if (state.view === 'today') renderToday();
        else renderProducts();
        updateTodayBadge();
    }

    function renderProducts() {
        const view = $('#view');
        const first = !$('#product-list');
        if (first) {
            view.innerHTML = `
                <div class="subtabs" id="subtabs"></div>
                <div class="page">
                    <div class="toolbar">
                        <input class="input" type="search" id="product-search" placeholder="${tr('Ieškoti...', 'Search...')}" value="${esc(state.search)}">
                        <span class="total" id="product-total"></span>
                    </div>
                    <div id="product-list"></div>
                </div>`;
            $('#product-search').addEventListener('input', (e) => {
                state.search = e.target.value;
                renderProducts();
            });
        }

        $('#subtabs').innerHTML = CATEGORIES.map((c) =>
            `<button type="button" class="chip ${c.key === state.category ? 'active' : ''}" data-act="category" data-key="${c.key}">${esc(c.label)}<span class="count">${imagesForCategory(c.key).length}</span></button>`
        ).join('');

        const category = CATEGORIES.find((c) => c.key === state.category);
        const items = imagesForCategory(state.category).filter((img) => matchesSearch(img, state.search));
        const productsWord = (n) => (IS_EN ? (n === 1 ? 'product' : 'products') : (n === 1 ? 'gaminys' : 'gaminiai'));
        $('#product-total').textContent = `${items.length} ${productsWord(items.length)}`;

        const list = $('#product-list');
        if (state.loading && state.images.length === 0) {
            list.innerHTML = `<div class="loading">${tr('Kraunama...', 'Loading...')}</div>`;
        } else if (!items.length) {
            list.innerHTML = emptyHtml('📦', state.search ? tr(`Nerasta gaminių pagal „${state.search}“`, `No products found for “${state.search}”`) : category.empty);
        } else {
            list.innerHTML = `<div class="grid">${items.map((img) => cardHtml(img, state.category)).join('')}</div>`;
        }
    }

    function renderToday() {
        const items = todayImages();
        const word = IS_EN ? (items.length === 1 ? 'product' : 'products') : (items.length === 1 ? 'gaminys' : 'gaminiai');
        $('#view').innerHTML = `
            <div class="page">
                <div class="toolbar"><span class="total" id="today-total">${items.length} ${word}</span></div>
                <div id="today-list">${
                    state.loading && state.images.length === 0
                        ? `<div class="loading">${tr('Kraunama...', 'Loading...')}</div>`
                        : items.length
                            ? `<div class="grid">${items.map((img) => cardHtml(img, cardCategory(img))).join('')}</div>`
                            : emptyHtml('📅', tr('Nėra gaminių pažymėtų šiandienai', 'No products marked for today'))
                }</div>
            </div>`;
    }

    // ---------- Add view ----------
    function renderAdd() {
        const f = state.addForm;
        const today = new Date();
        const minDate = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
        $('#view').innerHTML = `
            <div class="page form-narrow">
                <div class="photo-actions">
                    <label class="btn btn-green">📷 ${tr('Fotoaparatas', 'Camera')}<input type="file" accept="image/*" capture="environment" id="photo-cam" hidden></label>
                    <label class="btn">🖼 ${tr('Galerija', 'Gallery')}<input type="file" accept="image/*" multiple id="photo-gal" hidden></label>
                </div>
                <div id="photo-area"></div>

                <label class="check"><input type="checkbox" id="f-smel" ${f.smeliavimas ? 'checked' : ''}>${tr('Smėliavimas', 'Sandblasting')}</label>
                <label class="check"><input type="checkbox" id="f-grunt" ${f.gruntavimas ? 'checked' : ''}>${tr('Gruntavimas', 'Priming')}</label>
                <label class="check"><input type="checkbox" id="f-use-date" ${f.useDate ? 'checked' : ''}>${tr('Atidavimo data', 'Delivery date')}<span class="meta" id="f-date-meta"></span></label>
                <div class="field" id="f-date-wrap" ${f.useDate ? '' : 'hidden'}><input class="input" type="date" id="f-date" min="${minDate}" value="${esc(f.date)}"></div>
                <label class="check"><input type="checkbox" id="f-sms" ${f.sendSms ? 'checked' : ''}>${tr('Siųsti SMS klientui', 'Send SMS to customer')}<span class="meta">${tr('po įkėlimo', 'after upload')}</span></label>

                <div class="field" style="margin-top:16px"><label for="f-spalva">${tr('Spalva ir paviršius', 'Color and surface')}</label>
                    <input class="input" id="f-spalva" placeholder="${tr('Pvz.: Balta matinė', 'E.g. White matt')}" value="${esc(f.spalva)}"></div>
                <div class="field"><label for="f-klientas">${tr('Klientas', 'Customer')}</label>
                    <div class="suggest"><input class="input" id="f-klientas" placeholder="${tr('Kliento vardas - pradėkite rašyti', 'Customer name - start typing')}" autocomplete="off" value="${esc(f.klientas)}"><div class="suggest-list" id="f-suggest" hidden></div></div></div>
                <div class="field"><label for="f-pastabos">${tr('Pastabos', 'Notes')}</label>
                    <textarea class="textarea" id="f-pastabos" rows="2" placeholder="${tr('Papildoma informacija, pastabos', 'Additional information, notes')}">${esc(f.pastabos)}</textarea></div>

                <button type="button" class="btn btn-primary btn-block" id="f-submit">${tr('Įkelti', 'Upload')}</button>
            </div>`;

        const bind = (sel, key, prop = 'value') => $(sel).addEventListener('input', (e) => { f[key] = e.target[prop]; });
        bind('#f-smel', 'smeliavimas', 'checked');
        bind('#f-grunt', 'gruntavimas', 'checked');
        bind('#f-sms', 'sendSms', 'checked');
        bind('#f-spalva', 'spalva');
        bind('#f-klientas', 'klientas');
        bind('#f-pastabos', 'pastabos');
        bind('#f-date', 'date');

        const dateMeta = () => {
            const d = f.useDate && f.date ? new Date(`${f.date}T12:00:00`) : null;
            $('#f-date-meta').textContent = d ? `${f.date} (${Math.max(0, Math.ceil((d - new Date()) / DAY_MS))} ${tr('d.', 'days')})` : '';
        };
        $('#f-use-date').addEventListener('change', (e) => {
            f.useDate = e.target.checked;
            $('#f-date-wrap').hidden = !f.useDate;
            if (f.useDate && !f.date) {
                f.date = minDate;
                $('#f-date').value = minDate;
            }
            dateMeta();
        });
        $('#f-date').addEventListener('input', dateMeta);
        dateMeta();

        attachSuggest($('#f-klientas'), $('#f-suggest'), (client) => { f.pickedClient = client; });
        $('#photo-cam').addEventListener('change', (e) => addPhotos(e.target));
        $('#photo-gal').addEventListener('change', (e) => addPhotos(e.target));
        $('#f-submit').addEventListener('click', submitAdd);
        renderPhotos();
    }

    function renderPhotos() {
        const area = $('#photo-area');
        if (!area) return;
        area.innerHTML = state.addPhotos.length
            ? `<div class="thumbs">${state.addPhotos.map((p, i) => `<div class="thumb"><img src="${p.preview}" alt=""><button type="button" data-rm-photo="${i}" aria-label="${tr('Pašalinti', 'Remove')}">${icon('x', 16)}</button></div>`).join('')}</div>`
            : `<div class="photo-empty">${tr('Nuotrauka nepasirinkta', 'No photo selected')}</div>`;
        area.querySelectorAll('[data-rm-photo]').forEach((b) => b.addEventListener('click', () => {
            const [removed] = state.addPhotos.splice(+b.dataset.rmPhoto, 1);
            URL.revokeObjectURL(removed.preview);
            renderPhotos();
        }));
    }

    async function loadBitmap(file) {
        if (window.createImageBitmap) {
            try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { /* fall back */ }
        }
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(tr('Nepavyko nuskaityti nuotraukos', 'Could not read the photo'))); };
            img.src = url;
        });
    }

    async function compressImage(file, maxSide = 1600, quality = 0.8) {
        const bitmap = await loadBitmap(file);
        const w = bitmap.width, h = bitmap.height;
        const scale = Math.min(1, maxSide / Math.max(w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        if (bitmap.close) bitmap.close();
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
        if (!blob) throw new Error(tr('Nepavyko suspausti nuotraukos', 'Could not compress the photo'));
        return blob;
    }

    function blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.onerror = () => reject(new Error(tr('Nepavyko nuskaityti nuotraukos', 'Could not read the photo')));
            reader.readAsDataURL(blob);
        });
    }

    async function addPhotos(input) {
        const files = Array.from(input.files || []);
        input.value = '';
        for (const file of files) {
            if (state.addPhotos.length >= 10) { toast(tr('Daugiausiai 10 nuotraukų', 'At most 10 photos'), true); break; }
            try {
                const blob = await compressImage(file);
                state.addPhotos.push({ blob, preview: URL.createObjectURL(blob) });
                renderPhotos();
            } catch (e) {
                toast(e.message, true);
            }
        }
    }

    function attachSuggest(input, box, onSelect) {
        let matches = [];
        const search = (rawQuery) => {
            const q = norm(rawQuery.trim());
            if (!q) return [];
            const digits = rawQuery.replace(/\D/g, '');
            const digitsOnly = /^[\d\s+()-]+$/.test(rawQuery.trim()) && digits.length >= 3;
            return state.clients.filter((c) =>
                norm(`${c.display} ${c.phone}`).includes(q) ||
                (digitsOnly && String(c.phone || '').replace(/\D/g, '').includes(digits))
            ).slice(0, 20);
        };
        const render = () => {
            if (state.clients === null) {
                ensureClients().then(() => { if (state.clients !== null) render(); });
                return;
            }
            matches = search(input.value);
            box.hidden = matches.length === 0 || document.activeElement !== input;
            box.innerHTML = matches.map((c, i) => `<button type="button" class="suggest-item" data-i="${i}">${esc(c.display)}${c.phone ? `<small>${esc(c.phone)}</small>` : ''}</button>`).join('');
        };
        input.addEventListener('input', render);
        input.addEventListener('focus', render);
        input.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 150));
        box.addEventListener('mousedown', (e) => e.preventDefault());
        box.addEventListener('click', (e) => {
            const item = e.target.closest('.suggest-item');
            if (!item) return;
            const client = matches[+item.dataset.i];
            input.value = client.value;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            if (onSelect) onSelect(client);
            box.hidden = true;
        });
    }

    function completionDateIso(dateStr) {
        // Noon avoids shifting the calendar day across time zones
        return new Date(`${dateStr}T12:00:00`).toISOString();
    }

    async function submitAdd() {
        if (state.submitting) return;
        const f = state.addForm;
        if (!state.addPhotos.length) return toast(tr('Pridėkite bent vieną nuotrauką', 'Add at least one photo'), true);
        if (f.useDate && !f.date) return toast(tr('Pasirinkite atidavimo datą', 'Select a delivery date'), true);

        state.submitting = true;
        const btn = $('#f-submit');
        btn.disabled = true;
        btn.textContent = tr('Keliama...', 'Uploading...');
        try {
            const photos = [];
            for (const p of state.addPhotos) photos.push({ data: await blobToBase64(p.blob) });
            const res = await api('create', {
                fields: {
                    smeliavimas: f.smeliavimas,
                    gruntavimas: f.gruntavimas,
                    spalva_ir_pavirsuis: f.spalva,
                    klientas: f.klientas,
                    pastabos: f.pastabos,
                    completion_date: f.useDate && f.date ? completionDateIso(f.date) : null,
                },
                photos,
            });
            state.images.unshift(res.image);
            state.addPhotos.forEach((p) => URL.revokeObjectURL(p.preview));
            state.addPhotos = [];

            // Phone picked from suggestions only counts while the text is unchanged
            const picked = f.pickedClient && f.pickedClient.value === f.klientas ? f.pickedClient.phone : null;
            const smsPhone = extractPhoneFromKlientas(picked) || extractPhoneFromKlientas(f.klientas);
            const sendSms = f.sendSms;
            state.addForm = newAddForm();
            renderAdd();
            updateTodayBadge();

            let smsNote = '';
            if (sendSms && smsPhone) {
                try {
                    await api('send_sms', { orderCode: res.uniqueCode, phoneNumber: smsPhone, smsType: 'order_created' });
                    smsNote = `<p style="margin-top:10px;color:var(--text-dim);font-size:13px">${tr('SMS klientui išsiųsta', 'SMS sent to the customer')} (${esc(smsPhone)}).</p>`;
                } catch (e) {
                    smsNote = `<p style="margin-top:10px;color:#ff6b6b;font-size:13px">${tr('SMS nepavyko', 'SMS failed')}: ${esc(e.message)}</p>`;
                }
            } else if (sendSms) {
                smsNote = `<p style="margin-top:10px;color:var(--text-dim);font-size:13px">${tr('SMS neišsiųsta - nerastas kliento telefono numeris.', 'SMS not sent - customer phone number not found.')}</p>`;
            }

            openModal({
                title: tr('Sėkmingai įkelta!', 'Uploaded successfully!'),
                body: `<p>${tr('Gaminys sėkmingai įkeltas.', 'The product was uploaded successfully.')}</p>
                       <div class="code-box"><div style="font-size:12px;color:var(--text-dim)">${tr('Užsakymo kodas', 'Order code')}:</div><div class="code">${esc(res.uniqueCode)}</div></div>${smsNote}`,
                buttons: [{ label: tr('Gerai', 'OK'), cls: 'btn-primary' }],
            });
        } catch (e) {
            if (e.status !== 401) toast(e.message, true);
        } finally {
            state.submitting = false;
            const again = $('#f-submit');
            if (again) { again.disabled = false; again.textContent = tr('Įkelti', 'Upload'); }
        }
    }

    // ---------- Photo slider + lightbox ----------
    // Swipe/drag sideways to change photo; a tap (without dragging) calls onTap(index, xRatio)
    function mountSlider(el, urls, { start = 0, onTap } = {}) {
        const last = urls.length - 1;
        let index = Math.min(Math.max(start, 0), last);
        let dragX = 0, startX = 0, startY = 0, dragging = false;
        const multi = urls.length > 1;

        el.classList.add('slider');
        el.innerHTML = `<div class="slider-track">${urls.map((u) => `<img src="${esc(u)}" alt="" draggable="false">`).join('')}</div>` +
            (multi ? '<span class="slider-count"></span>' : '');
        const track = $('.slider-track', el);

        const render = (animate = true) => {
            track.style.transition = animate ? '' : 'none';
            track.style.transform = `translateX(calc(${-index * 100}% + ${dragX}px))`;
            if (multi) $('.slider-count', el).textContent = `${index + 1} / ${urls.length}`;
        };
        const go = (i) => {
            index = Math.min(Math.max(i, 0), last);
            dragX = 0;
            render();
        };

        el.addEventListener('pointerdown', (e) => {
            dragging = true;
            startX = e.clientX;
            startY = e.clientY;
            el.setPointerCapture(e.pointerId);
        });
        el.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            dragX = e.clientX - startX;
            const atEdge = (dragX > 0 && index === 0) || (dragX < 0 && index === last);
            if (atEdge) dragX *= 0.3;
            render(false);
        });
        const finish = (e, cancelled) => {
            if (!dragging) return;
            dragging = false;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            dragX = 0;
            if (!cancelled && Math.abs(dx) < 8 && Math.abs(dy) < 8) {
                render();
                const rect = el.getBoundingClientRect();
                if (onTap) onTap(index, (e.clientX - rect.left) / rect.width);
                return;
            }
            const threshold = Math.max(40, el.clientWidth * 0.15);
            if (dx <= -threshold) index = Math.min(index + 1, last);
            else if (dx >= threshold) index = Math.max(index - 1, 0);
            render();
        };
        el.addEventListener('pointerup', (e) => finish(e, false));
        el.addEventListener('pointercancel', (e) => finish(e, true));
        render();
        return { go, get index() { return index; } };
    }

    function openLightbox(urls, start = 0) {
        const root = $('#modal-root');
        const box = document.createElement('div');
        box.className = 'lightbox';
        box.innerHTML = `<button type="button" class="lightbox-close" aria-label="${tr('Uždaryti', 'Close')}">${icon('x', 24)}</button><div class="lb-slider"></div>`;
        root.appendChild(box);
        document.body.classList.add('modal-open');

        const close = () => {
            document.removeEventListener('keydown', onKey);
            box.remove();
            if (!root.children.length) document.body.classList.remove('modal-open');
        };
        const slider = mountSlider($('.lb-slider', box), urls, {
            start,
            onTap: (i, x) => {
                if (urls.length === 1) return close();
                slider.go(x > 0.5 ? i + 1 : i - 1);
            },
        });
        function onKey(e) {
            if (e.key === 'Escape') close();
            else if (e.key === 'ArrowRight') slider.go(slider.index + 1);
            else if (e.key === 'ArrowLeft') slider.go(slider.index - 1);
        }
        document.addEventListener('keydown', onKey);
        $('.lightbox-close', box).addEventListener('click', close);
    }

    // ---------- Details / edit ----------
    async function addPhotosToExisting(img, files) {
        const room = 10 - imageUrls(img).length;
        if (room <= 0) return toast(tr('Daugiausiai 10 nuotraukų', 'At most 10 photos'), true);
        toast(tr('Keliamos nuotraukos...', 'Uploading photos...'));
        try {
            const photos = [];
            for (const file of files.slice(0, room)) {
                photos.push({ data: await blobToBase64(await compressImage(file)) });
            }
            if (!photos.length) return;
            const res = await api('add_photos', { id: img.id, photos });
            Object.assign(img, res.image);
            refreshView();
            toast(tr('Nuotrauka pridėta sėkmingai!', 'Photo added successfully!'));
            return true;
        } catch (e) {
            if (e.status !== 401) toast(e.message, true);
        }
    }

    async function deleteProduct(img) {
        const count = imageUrls(img).length;
        const text = count > 1
            ? tr(`Ar tikrai norite ištrinti šį įrašą su ${count} nuotraukomis?`, `Are you sure you want to delete this record with ${count} photos?`)
            : tr('Ar tikrai norite ištrinti šį gaminį?', 'Are you sure you want to delete this product?');
        if (!(await confirmDialog(tr('Ištrinti gaminį', 'Delete product'), text))) return;
        try {
            await api('delete', { id: img.id });
            state.images = state.images.filter((i) => i !== img);
            refreshView();
            toast(tr('Gaminys ištrintas', 'Product deleted'));
        } catch (e) {
            if (e.status !== 401) toast(e.message, true);
        }
    }

    function showDetails(img) {
        const urls = imageUrls(img);
        const price = hasContent(img.matmenys) ? calcPrice(img, img.matmenys) : 0;
        const phone = extractPhoneFromKlientas(img.klientas);
        const row = (k, v) => v ? `<div class="detail-row"><div class="k">${esc(k)}</div><div class="v">${v}</div></div>` : '';
        const yes = tr('✔ Taip', '✔ Yes');
        const no = tr('✖ Ne', '✖ No');

        const modal = openModal({
            title: tr('Gaminio informacija', 'Product information'),
            dismissOnBackdrop: true,
            body: `
                ${urls.length ? '<div id="d-slider" class="inline"></div>' : ''}
                <div class="status-toggles" style="margin-top:0;margin-bottom:10px">
                    <label class="btn btn-sm">📷 ${tr('Fotoaparatas', 'Camera')}<input type="file" accept="image/*" capture="environment" data-add-photos hidden></label>
                    <label class="btn btn-sm">🖼 ${tr('Galerija', 'Gallery')}<input type="file" accept="image/*" multiple data-add-photos hidden></label>
                    <button type="button" class="btn btn-sm btn-danger" data-delete>🗑 ${tr('Ištrinti', 'Delete')}</button>
                </div>
                ${row(tr('Kodas', 'Code'), img.unique_code ? `<strong style="letter-spacing:2px;color:#60a5fa">${esc(img.unique_code)}</strong>` : '')}
                ${row(tr('Įkėlimo data', 'Upload date'), esc(formatDate(img.upload_date)))}
                ${row(tr('Terminas', 'Deadline'), img.completion_date ? `${esc(formatDate(img.completion_date))} (${esc(daysText(img, ''))})` : '')}
                ${row(tr('Smėliavimas', 'Sandblasting'), isTrue(img.smeliavimas) ? yes : no)}
                ${row(tr('Gruntavimas', 'Priming'), isTrue(img.gruntavimas) ? yes : no)}
                ${row(tr('Spalva', 'Color'), esc(img.spalva_ir_pavirsuis))}
                ${row(tr('Dažai sandėlyje', 'Paint in stock'), (isPaintReady(img) || isSandReady(img)) ? paintsBoxHtml(img.spalva_ir_pavirsuis) : '')}
                ${row(tr('Klientas', 'Customer'), `${esc(img.klientas)}${phone ? ` <a href="tel:${esc(phone)}" class="btn btn-sm" style="margin-left:6px">📞 ${tr('Skambinti', 'Call')}</a>` : ''}`)}
                ${row(tr('Matmenys', 'Dimensions'), esc(displayDims(img.matmenys)))}
                ${row(tr('Kaina', 'Price'), price > 0 ? `€${price.toFixed(2)}` : '')}
                ${row(tr('Pastabos', 'Notes'), esc(img.pastabos))}`,
            buttons: [
                { label: tr('Matuojam', 'Measure'), cls: 'btn-green', value: 'measure' },
                { label: tr('Redaguoti', 'Edit'), value: 'edit' },
            ],
        });

        if (urls.length) {
            mountSlider($('#d-slider', modal.el), urls, { onTap: (i) => openLightbox(urls, i) });
        }
        modal.el.addEventListener('change', async (e) => {
            if (!e.target.matches('[data-add-photos]')) return;
            const files = Array.from(e.target.files || []);
            e.target.value = '';
            if (files.length && (await addPhotosToExisting(img, files))) {
                modal.close(null);
                showDetails(img);
            }
        });
        modal.el.addEventListener('click', (e) => {
            if (e.target.closest('[data-delete]')) modal.close('delete');
        });

        modal.result.then((choice) => {
            if (choice === 'measure') {
                markFinished(img, { setMeasured: state.view === 'products' && state.category === 'painted_tag' });
            } else if (choice === 'edit') {
                showEdit(img);
            } else if (choice === 'delete') {
                deleteProduct(img);
            }
        });
    }

    function showEdit(img) {
        const toDateInput = (v) => { const d = parseDate(v); return d ? formatDate(v) : ''; };
        const chk = (id, label, value) => `<label class="check"><input type="checkbox" id="${id}" ${isTrue(value) ? 'checked' : ''}>${label}</label>`;

        const modal = openModal({
            title: 'Redaguoti',
            body: `
                <div class="field-label">${tr('Procesai', 'Processes')}</div>
                ${chk('e-smel', tr('Smėliavimas', 'Sandblasting'), img.smeliavimas)}
                ${chk('e-grunt', tr('Gruntavimas', 'Priming'), img.gruntavimas)}
                <div class="field-label" style="margin-top:14px">${tr('Darbų eiga', 'Progress')}</div>
                ${chk('e-sand', tr('Nusmėliuotas', 'Sandblasted'), img.sandblasted_tag)}
                ${chk('e-painted', tr('Baigtas ir gali būti matuojamas', 'Finished and ready for measuring'), img.painted_tag)}
                ${chk('e-measured', tr('Pamatuotas', 'Measured'), img.measured_tag)}
                ${chk('e-today', tr('Daryti šiandien', 'Do today'), img.do_today_tag)}
                <div class="field" style="margin-top:14px"><label for="e-date">${tr('Atidavimo terminas', 'Delivery deadline')}</label>
                    <div style="display:flex;gap:8px"><input class="input" type="date" id="e-date" value="${esc(toDateInput(img.completion_date))}"><button type="button" class="btn" id="e-date-clear">${tr('Valyti', 'Clear')}</button></div></div>
                <div class="field"><label for="e-spalva">${tr('Spalva ir paviršius', 'Color and surface')}</label><input class="input" id="e-spalva" value="${esc(img.spalva_ir_pavirsuis || '')}"></div>
                <div class="field"><label for="e-klientas">${tr('Klientas', 'Customer')}</label>
                    <div class="suggest"><input class="input" id="e-klientas" autocomplete="off" value="${esc(img.klientas || '')}"><div class="suggest-list" id="e-suggest" hidden></div></div></div>
                <div class="field"><label for="e-pastabos">${tr('Pastabos', 'Notes')}</label><textarea class="textarea" id="e-pastabos" rows="2">${esc(img.pastabos || '')}</textarea></div>`,
            buttons: [
                { label: tr('Atšaukti', 'Cancel'), value: null },
                {
                    label: tr('Išsaugoti', 'Save'), cls: 'btn-primary',
                    onClick: (el) => {
                        const next = {
                            smeliavimas: $('#e-smel', el).checked,
                            gruntavimas: $('#e-grunt', el).checked,
                            sandblasted_tag: $('#e-sand', el).checked,
                            painted_tag: $('#e-painted', el).checked,
                            measured_tag: $('#e-measured', el).checked,
                            do_today_tag: $('#e-today', el).checked,
                            spalva_ir_pavirsuis: $('#e-spalva', el).value.trim(),
                            klientas: $('#e-klientas', el).value.trim(),
                            pastabos: $('#e-pastabos', el).value.trim(),
                        };
                        const dateVal = $('#e-date', el).value;
                        if (dateVal !== toDateInput(img.completion_date)) {
                            next.completion_date = dateVal ? completionDateIso(dateVal) : null;
                        }
                        const changed = {};
                        for (const [k, v] of Object.entries(next)) {
                            const old = typeof v === 'boolean' ? isTrue(img[k]) : (k === 'completion_date' ? undefined : String(img[k] ?? ''));
                            if (k === 'completion_date' || old !== v) changed[k] = v;
                        }
                        modal.value = changed;
                    },
                    value: undefined,
                },
            ],
        });

        $('#e-date-clear', modal.el).addEventListener('click', () => { $('#e-date', modal.el).value = ''; });
        attachSuggest($('#e-klientas', modal.el), $('#e-suggest', modal.el));
        ensureClients();

        modal.result.then(async (ok) => {
            if (ok === null) return;
            const changed = modal.value;
            if (!Object.keys(changed).length) return toast(tr('Jokie duomenys nepasikeitė', 'No data was changed'));
            const justPainted = changed.painted_tag === true;
            if (await updateImage(img, changed)) {
                const n = Object.keys(changed).length;
                toast(tr(n === 1 ? 'Atnaujintas 1 laukas' : `Atnaujinta ${n} laukų`, n === 1 ? '1 field updated' : `${n} fields updated`));
                if (justPainted) await maybeSendReadyForPickupSms(img);
            }
        });
    }

    // ---------- Events ----------
    function handleViewClick(e) {
        const el = e.target.closest('[data-act]');
        if (!el) return;
        const act = el.dataset.act;

        if (act === 'category') {
            state.category = el.dataset.key;
            renderProducts();
            return;
        }
        const img = findImage(el.dataset.id);
        if (!img) return;

        switch (act) {
            case 'details': showDetails(img); break;
            case 'today': updateImage(img, { do_today_tag: !isTrue(img.do_today_tag) }); break;
            case 'sand': markSanded(img); break;
            case 'paint': markPainted(img); break;
            case 'measure': markFinished(img, { setMeasured: true }); break;
        }
    }

    function init() {
        $('#login-form').addEventListener('submit', handleLogin);
        $('#logout-btn').addEventListener('click', () => logout());
        $('#refresh-btn').addEventListener('click', () => loadData({ silent: true }));
        $('#view').addEventListener('click', handleViewClick);
        document.querySelectorAll('.nav-btn').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && state.user && Date.now() - state.loadedAt > REFRESH_AFTER_MS) {
                loadData({ silent: true });
            }
        });
        checkSession();
    }

    document.addEventListener('DOMContentLoaded', init);
})();
