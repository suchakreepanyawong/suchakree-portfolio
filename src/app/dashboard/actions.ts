'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import sharp from 'sharp';
import { createSupabaseServerClient } from '@/lib/supabase-server';
import { PUBLIC_STORAGE_URL } from '@/lib/supabase';
import { isAuthorizedEmail, isOwner } from '@/lib/owner';
import { triggerGitHubContribution } from '@/lib/github-sync';

const TABLES = [
  'certificates',
  'activities',
  'projects',
  'experiences',
  'education',
  'skills',
  'skill_categories',
  'social_links',
] as const;
type TableName = (typeof TABLES)[number];

async function requireAdmin() {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error('ไม่ได้รับอนุญาต');

  // อนุญาตเฉพาะเจ้าของ หรือผู้ที่อยู่ในลิสต์ authorized_users เท่านั้น
  // user.email อาจเป็น undefined สำหรับ Google OAuth → ใช้ user_metadata.email เป็น fallback
  const userEmail =
    user.email?.trim() || (user.user_metadata?.email as string | undefined)?.trim() || null;
  if (!(await isAuthorizedEmail(supabase, userEmail))) {
    throw new Error('บัญชีนี้ไม่มีสิทธิ์แก้ไขข้อมูล');
  }

  // ตรวจสอบอายุของ Session (บังคับ 1 ชั่วโมง / 3,600,000 ms)
  const cookieStore = cookies();
  const sessionAtCookie = cookieStore.get('dashboard_session_at')?.value;
  const sessionAt = sessionAtCookie ? parseInt(sessionAtCookie, 10) : 0;
  if (!sessionAt || Date.now() - sessionAt > 60 * 60 * 1000) {
    throw new Error('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
  }

  const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (data?.nextLevel === 'aal2' && data?.currentLevel !== 'aal2') {
    throw new Error('ต้องยืนยัน OTP ก่อนใช้งาน');
  }

  return supabase;
}

/** อัปโหลดรูป: บีบอัดเป็น WebP 2 ขนาด (เต็ม 1600px / thumb 480px) แล้วเก็บใน Storage */
export async function uploadImage(formData: FormData): Promise<{ full: string; thumb: string }> {
  const supabase = await requireAdmin();

  const file = formData.get('file') as File | null;
  if (!file || file.size === 0) throw new Error('ไม่พบไฟล์รูป');
  if (!file.type.startsWith('image/')) throw new Error('รองรับเฉพาะไฟล์รูปภาพ');
  if (file.size > 15 * 1024 * 1024) throw new Error('ไฟล์ใหญ่เกิน 15MB');

  const buffer = Buffer.from(await file.arrayBuffer());
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const full = await sharp(buffer)
    .rotate()
    .resize({ width: 1600, withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();

  const thumb = await sharp(buffer)
    .rotate()
    .resize({ width: 480, withoutEnlargement: true })
    .webp({ quality: 70 })
    .toBuffer();

  const path = `${name}.webp`;
  const thumbPath = `${name}-thumb.webp`;

  const uploads = await Promise.all([
    supabase.storage.from('portfolio').upload(path, full, { contentType: 'image/webp', upsert: true }),
    supabase.storage.from('portfolio').upload(thumbPath, thumb, { contentType: 'image/webp', upsert: true }),
  ]);
  const failed = uploads.find((u) => u.error);
  if (failed?.error) throw new Error(`อัปโหลดไม่สำเร็จ: ${failed.error.message}`);

  return {
    full: `${PUBLIC_STORAGE_URL}/${path}`,
    thumb: `${PUBLIC_STORAGE_URL}/${thumbPath}`,
  };
}

export async function uploadResume(formData: FormData): Promise<{ url: string; filename: string }> {
  const supabase = await requireAdmin();
  const file = formData.get('file') as File | null;
  if (!file || file.size === 0) throw new Error('ไม่พบไฟล์ Resume');
  const isPdfMime = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  if (!isPdfMime) throw new Error('รองรับเฉพาะไฟล์ PDF');
  if (file.size > 15 * 1024 * 1024) throw new Error('ไฟล์ใหญ่เกิน 15MB');

  const buffer = Buffer.from(await file.arrayBuffer());
  if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('ไฟล์ที่เลือกไม่ใช่ไฟล์ PDF ที่ถูกต้อง');
  }

  const rawName = (file.name || 'resume.pdf').trim().replace(/[\\/]/g, '_');
  const originalName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
  const safeBase = originalName
    .replace(/\.pdf$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '') || 'resume';
  const path = `resumes/${Date.now()}/${safeBase}.pdf`;

  const { error } = await supabase.storage.from('portfolio').upload(path, buffer, {
    contentType: 'application/pdf',
    upsert: true,
  });
  if (error) throw new Error(`อัปโหลดไม่สำเร็จ: ${error.message}`);

  const url = `${PUBLIC_STORAGE_URL}/${path}`;
  const now = new Date().toISOString();
  const { error: contentError } = await supabase
    .from('site_content')
    .upsert(
      [
        { key: 'resume_url', value: url, updated_at: now },
        { key: 'resume_filename', value: originalName, updated_at: now },
      ],
      { onConflict: 'key' }
    );
  if (contentError) throw new Error(`บันทึกลิงก์ Resume ไม่สำเร็จ: ${contentError.message}`);

  revalidatePath('/');
  revalidatePath('/dashboard');
  return { url, filename: originalName };
}

async function uploadCertificateFile(formData: FormData): Promise<string> {
  const supabase = await requireAdmin();
  const file = formData.get('file') as File | null;
  if (!file || file.size === 0) throw new Error('ไม่พบไฟล์ Certificate');
  if (!file.type.startsWith('image/') && file.type !== 'application/pdf') throw new Error('รองรับเฉพาะไฟล์รูปภาพหรือ PDF');
  if (file.size > 15 * 1024 * 1024) throw new Error('ไฟล์ใหญ่เกิน 15MB');

  const source = Buffer.from(await file.arrayBuffer());
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const full = await sharp(source)
    .rotate()
    .resize({ width: 1600, withoutEnlargement: true })
    .webp({ quality: 85 })
    .toBuffer();
  const thumb = await sharp(source)
    .rotate()
    .resize({ width: 480, withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer();
  const uploads = await Promise.all([
    supabase.storage.from('portfolio').upload(`certificates/${name}.webp`, full, { contentType: 'image/webp', upsert: false }),
    supabase.storage.from('portfolio').upload(`certificates/${name}-thumb.webp`, thumb, { contentType: 'image/webp', upsert: false }),
  ]);
  const failed = uploads.find((result) => result.error);
  if (failed?.error) throw new Error(`อัปโหลด Certificate ไม่สำเร็จ: ${failed.error.message}`);
  return `${PUBLIC_STORAGE_URL}/certificates/${name}.webp`;
}

function parseForm(formData: FormData): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const pair of Array.from(formData.entries())) {
    const [key, value] = pair;
    if (key === 'file' || key === 'id' || key.startsWith('__checkbox_')) continue;
    if (typeof value !== 'string') continue;
    const v = value.trim();
    if (key === 'category' && v === '') {
      obj[key] = '';
      continue;
    }
    if (v === '') continue;
    if (key === 'sort_order' || key === 'is_current' || key === 'featured' || key === 'show_visit' || key === 'show_github') {
      obj[key] = key === 'sort_order' ? parseInt(v, 10) || 0 : v === 'true' || v === 'on';
      continue;
    }
    if (key === 'points' || key === 'tech_stack') {
      obj[key] = v.split('\n').map((line) => line.trim()).filter(Boolean);
      continue;
    }
    obj[key] = v;
  }
  // checkbox ที่ไม่ถูกติ๊กจะไม่ถูกส่งมาเลย — ใช้ hidden marker ตรวจ
  if (formData.has('__checkbox_is_current') && !('is_current' in obj)) {
    obj.is_current = false;
  }
  if (formData.has('__checkbox_featured') && !('featured' in obj)) {
    obj.featured = false;
  }
  for (const key of ['show_visit', 'show_github']) {
    if (formData.has(`__checkbox_${key}`) && !(key in obj)) obj[key] = false;
  }
  return obj;
}

export async function saveRow(tableName: string, formData: FormData): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!TABLES.includes(tableName as TableName)) throw new Error('ตารางไม่ถูกต้อง');
    const supabase = await requireAdmin();

    const data = parseForm(formData);

    // ถ้ามีไฟล์รูปแนบมา → อัปโหลดแล้วเก็บ URL (image_url เก็บตัวเต็ม)
    const file = formData.get('file') as File | null;
    if (file && file.size > 0) {
      const full = tableName === 'certificates'
        ? await uploadCertificateFile(formData)
        : (await uploadImage(formData)).full;
      data.image_url = full;
      if (tableName === 'education' || tableName === 'experiences') {
        data.logo_url = full;
        delete data.image_url;
      }
    }

    const id = formData.get('id') as string | null;
    const isNew = !id || id === 'new';
    const query = !isNew
      ? supabase.from(tableName).update(data).eq('id', id)
      : supabase.from(tableName).insert(data);
    const { error } = await query;
    if (error) throw new Error(error.message);

    // ยิงสร้าง Commit ไปยัง GitHub ทันที (Background) เพื่อบันทึก Contribution ให้กราฟเขียว
    triggerGitHubContribution({
      action: isNew ? 'create' : 'update',
      tableName,
      detail: (data.title || data.name || data.degree || '') as string,
    }).catch(() => {});

    revalidatePath('/');
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'บันทึกไม่สำเร็จ' };
  }
}

/** อัปเดต image_url ของ row ใน table (ใช้สำหรับ Migration PDF → WebP) */
export async function updateImageUrl(
  tableName: string,
  id: string,
  imageUrl: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!TABLES.includes(tableName as TableName)) throw new Error('ตารางไม่ถูกต้อง');
    const supabase = await requireAdmin();
    const { error } = await supabase.from(tableName).update({ image_url: imageUrl }).eq('id', id);
    if (error) throw new Error(error.message);
    revalidatePath('/');
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'อัปเดตไม่สำเร็จ' };
  }
}

export async function deleteRow(tableName: string, id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!TABLES.includes(tableName as TableName)) throw new Error('ตารางไม่ถูกต้อง');
    const supabase = await requireAdmin();

    const { error } = await supabase.from(tableName).delete().eq('id', id);
    if (error) throw new Error(error.message);

    // ยิงสร้าง Commit ไปยัง GitHub เมื่อลบข้อมูล (Background)
    triggerGitHubContribution({
      action: 'delete',
      tableName,
      detail: `ID: ${id}`,
    }).catch(() => {});

    revalidatePath('/');
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'ลบไม่สำเร็จ' };
  }
}

/** จัดเรียงรายการใหม่ — ids เรียงตามลำดับที่ต้องการ */
export async function reorderRows(tableName: string, ids: string[]): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!TABLES.includes(tableName as TableName)) throw new Error('ตารางไม่ถูกต้อง');
    const supabase = await requireAdmin();

    for (let i = 0; i < ids.length; i++) {
      const { error } = await supabase.from(tableName).update({ sort_order: i + 1 }).eq('id', ids[i]);
      if (error) throw new Error(error.message);
    }

    revalidatePath('/');
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'จัดเรียงไม่สำเร็จ' };
  }
}

export async function saveSiteContent(entries: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
  try {
    const supabase = await requireAdmin();

    const rows = Object.entries(entries).map(([key, value]) => ({ key, value, updated_at: new Date().toISOString() }));
    const { error } = await supabase.from('site_content').upsert(rows, { onConflict: 'key' });
    if (error) throw new Error(error.message);

    revalidatePath('/');
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'บันทึกไม่สำเร็จ' };
  }
}

export async function signOut(): Promise<void> {
  const supabase = createSupabaseServerClient();
  await supabase.auth.signOut();
  const cookieStore = cookies();
  cookieStore.delete('dashboard_session_at');
  revalidatePath('/');
}

/* ---------- จัดการผู้ใช้ที่ได้รับอนุญาต (authorized_users) ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function addAuthorizedUser(email: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const supabase = await requireAdmin();
    const clean = email.trim().toLowerCase();
    if (!EMAIL_RE.test(clean)) throw new Error('รูปแบบอีเมลไม่ถูกต้อง');

    const { error } = await supabase.from('authorized_users').insert({ email: clean });
    if (error) {
      if (error.code === '23505') throw new Error('อีเมลนี้อยู่ในลิสต์อยู่แล้ว');
      throw new Error(error.message);
    }
    revalidatePath('/dashboard');
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'เพิ่มไม่สำเร็จ' };
  }
}

export async function removeAuthorizedUser(email: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const supabase = await requireAdmin();
    const clean = email.trim().toLowerCase();
    if (isOwner(clean)) throw new Error('เจ้าของหลักลบออกไม่ได้ (ป้องกันล็อกตัวเองออกจากระบบ)');

    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (user?.email?.trim().toLowerCase() === clean) {
      throw new Error('ไม่สามารถลบบัญชีที่กำลังใช้งานอยู่ได้');
    }

    const { error } = await supabase.from('authorized_users').delete().eq('email', clean);
    if (error) throw new Error(error.message);
    revalidatePath('/dashboard');
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'ลบไม่สำเร็จ' };
  }
}
