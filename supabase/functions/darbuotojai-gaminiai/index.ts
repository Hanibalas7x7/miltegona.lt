// Edge Function: darbuotojai-gaminiai
// Products (images table) workflow for the employee web page /gaminiai/.
// Same auth as other darbuotojai-* functions: Bearer session token of an employee/admin.
//
// POST { action: 'list' }                                  -> { images, settings, paints }
// POST { action: 'clients' }                               -> { clients }
// POST { action: 'update', id, fields }                    -> { image }
// POST { action: 'create', fields, photos: [{ data }] }    -> { image, uniqueCode }
// POST { action: 'add_photos', id, photos: [{ data }] }    -> { image }
// POST { action: 'delete', id }                            -> { ok }
// POST { action: 'order_phone', orderCode }                -> { phone }
// POST { action: 'send_sms', orderCode, phoneNumber, smsType } -> { ok }  (queues a gate_commands row; the gate device sends the SMS)
// photos[].data is base64 JPEG.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

// Rate limiting - generous, because the page refreshes often
const rateLimitMap = new Map<string, { count: number; resetTime: number }>();
const RATE_LIMIT = 1200;
const RATE_LIMIT_WINDOW = 60 * 60 * 1000;

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const record = rateLimitMap.get(ip);
  if (!record || now > record.resetTime) {
    rateLimitMap.set(ip, { count: 1, resetTime: now + RATE_LIMIT_WINDOW });
    return true;
  }
  if (record.count >= RATE_LIMIT) return false;
  record.count++;
  return true;
}

const LIST_COLUMNS = [
  'id', 'filename', 'image_url', 'unique_code', 'upload_date', 'completion_date', 'painted_date',
  'smeliavimas', 'gruntavimas', 'sandblasted_tag', 'need_painting_tag', 'painted_tag',
  'measured_tag', 'do_today_tag', 'paid_tag', 'delivered_tag',
  'spalva_ir_pavirsuis', 'klientas', 'pastabos', 'matmenys',
].join(', ');

const SETTING_KEYS = [
  'sandblasting_price', 'priming_price', 'painting_price', 'minimum_charge',
  'sandblasting_price_2027', 'priming_price_2027', 'painting_price_2027',
  'weight_tier1_threshold', 'weight_tier1_percent',
  'weight_tier2_threshold', 'weight_tier2_percent',
  'weight_tier3_threshold', 'weight_tier3_percent',
];

const BOOLEAN_FIELDS = [
  'smeliavimas', 'gruntavimas', 'sandblasted_tag', 'need_painting_tag', 'painted_tag',
  'measured_tag', 'do_today_tag',
];
const TEXT_FIELDS: Record<string, number> = {
  matmenys: 5000, pastabos: 2000, klientas: 500, spalva_ir_pavirsuis: 500,
};
const SMS_TYPES = ['order_created', 'ready_for_pickup'];

const MAX_PHOTOS = 10;
const MAX_PHOTO_BYTES = 6 * 1024 * 1024;

// Same rules as GateControlService._normalizeMobileCandidate in Miltegona_Manager
function normalizeMobile(raw: string): string | null {
  const phone = raw.replace(/[^\d+]/g, '');
  if (!phone) return null;
  if (phone.startsWith('+')) return /^\+\d{8,15}$/.test(phone) ? phone : null;
  if (phone.startsWith('370') && phone.length === 11) return `+${phone}`;
  if (/^06\d{7}$/.test(phone)) return phone;
  if (/^6\d{7}$/.test(phone)) return `0${phone}`;
  return null;
}
// Excludes confusing characters: 0, 1, I, L, O (same alphabet as the Manager app)
const UNIQUE_CODE_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

// deno-lint-ignore no-explicit-any
async function uploadPhotos(supabaseAdmin: any, photos: any[]): Promise<{
  uploaded: { filename: string; url: string; size: number }[];
  cleanup: () => Promise<void>;
  error?: string;
}> {
  const publicBase = (Deno.env.get('PUBLIC_SUPABASE_URL') || 'https://main.miltegona.lt').replace(/\/+$/, '');
  const timestamp = Date.now();
  const uploaded: { filename: string; url: string; size: number }[] = [];
  const cleanup = async () => {
    if (uploaded.length > 0) {
      await supabaseAdmin.storage.from('images').remove(uploaded.map((u) => u.filename));
    }
  };

  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    let bytes: Uint8Array | null = null;
    if (typeof photo?.data === 'string') {
      try {
        bytes = Uint8Array.from(atob(photo.data), (c) => c.charCodeAt(0));
      } catch { /* invalid base64 */ }
    }
    if (!bytes) {
      await cleanup();
      return { uploaded, cleanup, error: 'Neteisinga nuotrauka' };
    }
    if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) {
      await cleanup();
      return { uploaded, cleanup, error: 'Nuotrauka per didelė' };
    }

    const filename = `image_${timestamp}_${i + 1}.jpg`;
    const { error: uploadError } = await supabaseAdmin.storage
      .from('images')
      .upload(filename, bytes, { contentType: 'image/jpeg' });
    if (uploadError) {
      await cleanup();
      throw uploadError;
    }
    uploaded.push({
      filename,
      url: `${publicBase}/storage/v1/object/public/images/${filename}`,
      size: bytes.length,
    });
  }
  return { uploaded, cleanup };
}

const splitPipes = (v: unknown) => String(v ?? '').split('|').map((s) => s.trim()).filter(Boolean);

function generateCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return Array.from(bytes, (b) => UNIQUE_CODE_CHARS[b % UNIQUE_CODE_CHARS.length]).join('');
}

function parseCompletionDate(value: unknown): string | null | undefined {
  if (value === null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const d = new Date(value);
  return isNaN(d.getTime()) ? undefined : d.toISOString();
}

// deno-lint-ignore no-explicit-any
function sanitizeFields(input: any): { fields?: Record<string, unknown>; error?: string } {
  if (!input || typeof input !== 'object') return { error: 'Trūksta laukų' };
  const out: Record<string, unknown> = {};

  for (const key of BOOLEAN_FIELDS) {
    if (key in input) {
      if (typeof input[key] !== 'boolean') return { error: `Neteisinga reikšmė: ${key}` };
      out[key] = input[key];
    }
  }
  for (const [key, max] of Object.entries(TEXT_FIELDS)) {
    if (key in input) {
      if (typeof input[key] !== 'string') return { error: `Neteisinga reikšmė: ${key}` };
      out[key] = input[key].trim().slice(0, max);
    }
  }
  if ('completion_date' in input) {
    const parsed = parseCompletionDate(input.completion_date);
    if (parsed === undefined) return { error: 'Neteisinga data' };
    out.completion_date = parsed;
  }
  return { fields: out };
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0] || 'unknown';
    if (!checkRateLimit(ip)) {
      return json({ error: 'Per daug bandymų. Bandykite vėliau.' }, 429);
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return json({ error: 'Authorization header privalomas' }, 401);
    }
    const sessionToken = authHeader.replace('Bearer ', '');

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    );

    const { data: { user }, error: userError } = await supabaseAdmin.auth.getUser(sessionToken);
    if (userError || !user) {
      return json({ error: 'Netinkama sesija' }, 401);
    }

    const { data: appUser, error: appUserError } = await supabaseAdmin
      .from('app_users')
      .select('role')
      .eq('email', user.email)
      .single();

    if (appUserError || !appUser || (appUser.role !== 'employee' && appUser.role !== 'admin')) {
      return json({ error: 'Prieiga neleista' }, 403);
    }

    const body = await req.json();
    const action = body?.action;

    if (action === 'list') {
      const { data: images, error } = await supabaseAdmin
        .from('images')
        .select(LIST_COLUMNS)
        .or('paid_tag.is.null,paid_tag.eq.false,delivered_tag.is.null,delivered_tag.eq.false')
        .order('upload_date', { ascending: false });
      if (error) throw error;

      const { data: settingRows } = await supabaseAdmin
        .from('admin_settings')
        .select('setting_key, setting_value')
        .in('setting_key', SETTING_KEYS);
      const settings: Record<string, string> = {};
      for (const row of settingRows ?? []) settings[row.setting_key] = row.setting_value;

      // Paint stock (same table the Manager app uses); a failure here must not break the product list
      const { data: paintRows } = await supabaseAdmin
        .from('added_paints')
        .select('ml_kodas, gamintojas, spalva, blizgumas, pavirsus, kiekis')
        .order('ml_kodas');
      // deno-lint-ignore no-explicit-any
      const paints = ((paintRows ?? []) as any[]).filter((p) =>
        (p.gamintojas ?? '').toString().trim() !== '' || (p.spalva ?? '').toString().trim() !== '');

      return json({ images: images ?? [], settings, paints });
    }

    if (action === 'clients') {
      const { data, error } = await supabaseAdmin
        .from('persons')
        .select('person_id, first_name, company:companies(company_name, company_number), contacts(phone_number, is_primary)')
        .order('first_name');
      if (error) throw error;

      const unique = new Map<string, { display: string; value: string; phone: string }>();
      // deno-lint-ignore no-explicit-any
      for (const person of (data ?? []) as any[]) {
        const firstName = (person.first_name ?? '').toString().trim();
        if (!firstName) continue;

        const company = Array.isArray(person.company) ? person.company[0] : person.company;
        const contacts = person.contacts ?? [];
        const primary = contacts.find((c: { is_primary?: boolean }) => c.is_primary) ?? contacts[0];
        const phone = (primary?.phone_number ?? '').toString();

        let display = firstName;
        let value = firstName;
        if (company) {
          const companyName = (company.company_name ?? '').toString().trim();
          display = companyName ? `${firstName} (#${company.company_number} ${companyName})` : `${firstName} (#${company.company_number})`;
          value = companyName ? `#${company.company_number} ${companyName} - ${firstName}` : `#${company.company_number} - ${firstName}`;
        }
        if (phone) value = `${value} ${phone}`;

        unique.set(display, { display, value, phone });
      }
      const clients = [...unique.values()].sort((a, b) => a.display.localeCompare(b.display));
      return json({ clients });
    }

    if (action === 'update') {
      const id = body.id;
      if (typeof id !== 'number' && typeof id !== 'string') {
        return json({ error: 'Trūksta gaminio ID' }, 400);
      }
      const { fields, error: fieldsError } = sanitizeFields(body.fields);
      if (fieldsError || !fields || Object.keys(fields).length === 0) {
        return json({ error: fieldsError ?? 'Nėra ką keisti' }, 400);
      }

      if (fields.painted_tag === true) {
        fields.painted_date = new Date().toISOString();
      }

      const { data: image, error } = await supabaseAdmin
        .from('images')
        .update(fields)
        .eq('id', id)
        .select(LIST_COLUMNS)
        .single();
      if (error) throw error;

      return json({ image });
    }

    if (action === 'create') {
      const { fields, error: fieldsError } = sanitizeFields(body.fields);
      if (fieldsError || !fields) return json({ error: fieldsError ?? 'Trūksta laukų' }, 400);

      const photos = Array.isArray(body.photos) ? body.photos : [];
      if (photos.length === 0) return json({ error: 'Pridėkite bent vieną nuotrauką' }, 400);
      if (photos.length > MAX_PHOTOS) return json({ error: `Daugiausiai ${MAX_PHOTOS} nuotraukų` }, 400);

      const up = await uploadPhotos(supabaseAdmin, photos);
      if (up.error) return json({ error: up.error }, 400);
      const uploaded = up.uploaded;
      const cleanup = up.cleanup;

      const names = uploaded.map((u) => u.filename).join('|');
      const spalva = (fields.spalva_ir_pavirsuis as string | undefined) ?? '';
      const record = {
        filename: names,
        original_filename: names,
        file_path: names,
        image_url: uploaded.map((u) => u.url).join('|'),
        file_size: uploaded.reduce((sum, u) => sum + u.size, 0),
        smeliavimas: fields.smeliavimas ?? false,
        gruntavimas: fields.gruntavimas ?? false,
        measured_tag: false,
        painted_tag: false,
        sandblasted_tag: false,
        need_painting_tag: spalva.length > 0,
        spalva_ir_pavirsuis: spalva,
        klientas: (fields.klientas as string | undefined) ?? '',
        pastabos: (fields.pastabos as string | undefined) ?? '',
        upload_date: new Date().toISOString(),
        do_today_tag: false,
        paid_tag: false,
        delivered_tag: false,
        completion_date: fields.completion_date ?? null,
      };

      // images.unique_code has a UNIQUE index, so a collision (also with a code created
      // by the Manager app at the same moment) surfaces as 23505 and we retry with a new code.
      let image = null;
      let uniqueCode = '';
      let insertError = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        uniqueCode = generateCode();
        const result = await supabaseAdmin
          .from('images')
          .insert({ ...record, unique_code: uniqueCode })
          .select(LIST_COLUMNS)
          .single();
        if (!result.error) {
          image = result.data;
          insertError = null;
          break;
        }
        insertError = result.error;
        if (result.error.code !== '23505') break;
      }
      if (!image) {
        await cleanup();
        throw insertError;
      }

      return json({ image, uniqueCode });
    }

    if (action === 'add_photos') {
      const id = body.id;
      if (typeof id !== 'number' && typeof id !== 'string') {
        return json({ error: 'Trūksta gaminio ID' }, 400);
      }
      const photos = Array.isArray(body.photos) ? body.photos : [];
      if (photos.length === 0) return json({ error: 'Pridėkite bent vieną nuotrauką' }, 400);

      const { data: current, error: currentError } = await supabaseAdmin
        .from('images')
        .select('filename, image_url, file_path, original_filename, file_size')
        .eq('id', id)
        .single();
      if (currentError || !current) return json({ error: 'Gaminys nerastas' }, 404);

      if (splitPipes(current.filename).length + photos.length > MAX_PHOTOS) {
        return json({ error: `Daugiausiai ${MAX_PHOTOS} nuotraukų` }, 400);
      }

      const up = await uploadPhotos(supabaseAdmin, photos);
      if (up.error) return json({ error: up.error }, 400);

      const join = (existing: unknown, added: string[]) => [...splitPipes(existing), ...added].join('|');
      const names = up.uploaded.map((u) => u.filename);
      const { data: image, error } = await supabaseAdmin
        .from('images')
        .update({
          filename: join(current.filename, names),
          image_url: join(current.image_url, up.uploaded.map((u) => u.url)),
          file_path: join(current.file_path, names),
          original_filename: join(current.original_filename, names),
          file_size: (current.file_size ?? 0) + up.uploaded.reduce((sum, u) => sum + u.size, 0),
        })
        .eq('id', id)
        .select(LIST_COLUMNS)
        .single();
      if (error) {
        await up.cleanup();
        throw error;
      }
      return json({ image });
    }

    if (action === 'delete') {
      const id = body.id;
      if (typeof id !== 'number' && typeof id !== 'string') {
        return json({ error: 'Trūksta gaminio ID' }, 400);
      }
      const { data: current, error: currentError } = await supabaseAdmin
        .from('images')
        .select('file_path, filename')
        .eq('id', id)
        .single();
      if (currentError || !current) return json({ error: 'Gaminys nerastas' }, 404);

      const { error } = await supabaseAdmin.from('images').delete().eq('id', id);
      if (error) throw error;

      const files = splitPipes(current.file_path || current.filename);
      if (files.length > 0) {
        const { error: storageError } = await supabaseAdmin.storage.from('images').remove(files);
        if (storageError) console.error('Storage cleanup failed:', storageError);
      }
      return json({ ok: true });
    }

    if (action === 'order_phone') {
      const orderCode = typeof body.orderCode === 'string' ? body.orderCode : '';
      if (!orderCode) return json({ phone: null });
      const { data } = await supabaseAdmin
        .from('gate_commands')
        .select('phone_number')
        .eq('order_code', orderCode)
        .not('phone_number', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      return json({ phone: data?.phone_number ?? null });
    }

    if (action === 'send_sms') {
      const orderCode = typeof body.orderCode === 'string' ? body.orderCode : '';
      const smsType = body.smsType ?? 'order_created';
      const phone = typeof body.phoneNumber === 'string' ? normalizeMobile(body.phoneNumber) : null;
      if (!phone) return json({ error: 'Neteisingas telefono numeris' }, 400);
      if (!SMS_TYPES.includes(smsType)) return json({ error: 'Neteisingas SMS tipas' }, 400);

      const { data: order } = await supabaseAdmin
        .from('images')
        .select('id')
        .eq('unique_code', orderCode)
        .maybeSingle();
      if (!order) return json({ error: 'Užsakymas nerastas' }, 404);

      // The gate control device picks this row up and sends the SMS
      const { error } = await supabaseAdmin.from('gate_commands').insert({
        command: 'send_sms',
        user_id: user.id,
        phone_number: phone,
        order_code: orderCode,
        sms_type: smsType,
        created_at: new Date().toISOString(),
        status: 'pending',
      });
      if (error) throw error;
      return json({ ok: true });
    }

    return json({ error: 'Nežinomas veiksmas' }, 400);
  } catch (error) {
    console.error('darbuotojai-gaminiai error:', error);
    return json({ error: 'Serverio klaida' }, 500);
  }
});
