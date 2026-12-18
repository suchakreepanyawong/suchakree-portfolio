import { NextRequest, NextResponse } from 'next/server';
import { createServerClient, supabaseUrl } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

function extractFileNameFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const raw = decodeURIComponent(pathname.split('/').pop() ?? '').trim();
    return raw || 'resume.pdf';
  } catch {
    return 'resume.pdf';
  }
}

export async function GET(request: NextRequest) {
  try {
    const supabase = createServerClient();
    const { data, error } = await supabase
      .from('site_content')
      .select('key,value')
      .in('key', ['resume_url', 'resume_filename']);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const map = Object.fromEntries((data ?? []).map((row) => [row.key, row.value ?? '']));
    const resumeUrl = map.resume_url?.trim();
    if (!resumeUrl) {
      return NextResponse.json({ error: 'Resume not found' }, { status: 404 });
    }

    // ป้องกัน SSRF: อนุญาตเฉพาะไฟล์จาก Supabase Storage ของโปรเจกต์นี้เท่านั้น
    const expectedPrefix = `${supabaseUrl}/storage/v1/object/public/portfolio/`;
    if (!resumeUrl.startsWith(expectedPrefix)) {
      return NextResponse.json({ error: 'Invalid resume source' }, { status: 400 });
    }

    const upstream = await fetch(resumeUrl, { cache: 'no-store' });
    if (!upstream.ok || !upstream.body) {
      return NextResponse.json({ error: 'Failed to fetch resume file' }, { status: 502 });
    }

    const rawName = (map.resume_filename?.trim() || extractFileNameFromUrl(resumeUrl)).replace(/[\r\n]/g, '');
    const fileName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
    const asciiFallback = fileName.replace(/[^\x20-\x7E]|["\\;]/g, '_') || 'resume.pdf';
    const encodedName = encodeURIComponent(fileName);
    const inline = request.nextUrl.searchParams.get('inline') === '1';
    const dispositionType = inline ? 'inline' : 'attachment';

    return new NextResponse(upstream.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unable to download resume' },
      { status: 500 }
    );
  }
}
