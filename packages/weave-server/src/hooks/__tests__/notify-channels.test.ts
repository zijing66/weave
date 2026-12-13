import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  sendToChannel,
  sendChannelContent,
  sendEmailDirect,
  emailRecipientAllowed,
  feishuSign,
  dingtalkSign,
} from '../notify-channels.js';
import type { NotifyChannelRow } from '../../repositories/notify-channels.js';

/**
 * 外发通道适配器：平台差异只在载荷形状与签名位置（飞书签名进 body、钉钉进
 * URL、其余直发），签名用固定向量钉死（两者同为 HMAC-SHA256 base64 但 key
 * 构造相反，最容易写混）。
 */

const mockNodemailer = vi.hoisted(() => {
  const sendMail = vi.fn(async () => ({ messageId: 'mid-1' }));
  const createTransport = vi.fn(() => ({ sendMail }));
  return { sendMail, createTransport };
});

vi.mock('nodemailer', () => ({ default: { createTransport: mockNodemailer.createTransport } }));

const channel = (kind: NotifyChannelRow['kind'], config: NotifyChannelRow['config']): NotifyChannelRow => ({
  id: 'c1',
  kind,
  name: 'test',
  config,
  enabled: true,
  createdAt: new Date().toISOString(),
});

const fakeFetch = (status = 200, text = '{"errcode":0}') => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (input: unknown, init: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(text, { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
};

const payload = { title: 'Title', body: 'Body' };

describe('signatures', () => {
  it('飞书签名 = HMAC(key="ts\\nsecret", msg="") base64', () => {
    expect(feishuSign(1_700_000_000, 'sec')).toBe('ttGYnPblC3CcNExnS7y5igm57JhpqZJtHpJ+TURiUeg=');
  });

  it('钉钉签名 = HMAC(key=secret, msg="ts\\nsecret") base64', () => {
    expect(dingtalkSign(1_700_000_000, 'sec')).toBe('cf42ICPYLw6bZPdT9RYqB9aTVcBpg/4C+X63xCzV4bs=');
  });
});

describe('sendToChannel', () => {
  it('企微 = text 消息直发 webhook URL', async () => {
    const { fn, calls } = fakeFetch();
    const result = await sendToChannel(channel('wecom', { url: 'https://qy.example/hook?key=k' }), payload, fn);
    expect(result.ok).toBe(true);
    expect(calls[0]!.url).toBe('https://qy.example/hook?key=k');
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual({ msgtype: 'text', text: { content: 'Title\nBody' } });
  });

  it('飞书带密钥 = 签名放 body', async () => {
    const { fn, calls } = fakeFetch();
    await sendToChannel(channel('feishu', { url: 'https://fs.example/hook', secret: 'sec' }), payload, fn);
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.msg_type).toBe('text');
    expect(body.sign).toBe(feishuSign(Number(body.timestamp), 'sec'));
  });

  it('飞书无密钥 = 不带签名键', async () => {
    const { fn, calls } = fakeFetch();
    await sendToChannel(channel('feishu', { url: 'https://fs.example/hook' }), payload, fn);
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.sign).toBeUndefined();
    expect(body.timestamp).toBeUndefined();
  });

  it('钉钉带密钥 = 签名拼进 URL', async () => {
    const { fn, calls } = fakeFetch();
    await sendToChannel(channel('dingtalk', { url: 'https://dd.example/robot?access_token=t', secret: 'sec' }), payload, fn);
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get('access_token')).toBe('t');
    expect(url.searchParams.get('sign')).toBe(dingtalkSign(Number(url.searchParams.get('timestamp')), 'sec'));
    expect(JSON.parse(String(calls[0]!.init.body)).msgtype).toBe('text');
  });

  it('退役 kind（serverchan/pushplus 行）= 如实报不支持', async () => {
    for (const kind of ['serverchan', 'pushplus'] as const) {
      const result = await sendToChannel(channel(kind, {}), payload);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('unsupported channel kind');
    }
  });

  it('飞书应用 = token → 按 chat_id 发 text（Bearer 头）', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const responses = ['{"code":0,"tenant_access_token":"tk"}', '{"code":0}'];
    const fn = (async (input: unknown, init: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(responses[calls.length - 1] ?? '{}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await sendToChannel(
      channel('feishu-app', { appId: 'a', appSecret: 's' }),
      payload,
      fn,
      'oc_chat',
    );
    expect(result.ok).toBe(true);
    expect(calls[0]!.url).toContain('tenant_access_token');
    expect(calls[1]!.url).toContain('/im/v1/messages?receive_id_type=chat_id');
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe('Bearer tk');
    expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({ receive_id: 'oc_chat', msg_type: 'text' });
  });

  it('钉钉应用 = token → groupMessages/send（msgKey sampleText + 访问令牌头）', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const responses = ['{"accessToken":"tk"}', '{}'];
    const fn = (async (input: unknown, init: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(responses[calls.length - 1] ?? '{}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await sendToChannel(
      channel('dingtalk-app', { appId: 'a', appSecret: 's', robotCode: 'r' }),
      payload,
      fn,
      'cid',
    );
    expect(result.ok).toBe(true);
    expect(calls[1]!.url).toContain('/v1.0/robot/groupMessages/send');
    expect((calls[1]!.init.headers as Record<string, string>)['x-acs-dingtalk-access-token']).toBe('tk');
    const body = JSON.parse(String(calls[1]!.init.body)) as { msgKey: string; msgParam: string };
    expect(body.msgKey).toBe('sampleText');
    expect(JSON.parse(body.msgParam)).toEqual({ content: 'Title\nBody' });
  });

  it('应用通道缺目标群 = failed 且不发请求', async () => {
    const { fn, calls } = fakeFetch();
    const result = await sendToChannel(channel('feishu-app', { appId: 'a', appSecret: 's' }), payload, fn);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('target group');
    expect(calls).toHaveLength(0);
  });

  it('HTTP 失败照实回 failed', async () => {
    const { fn } = fakeFetch(500, 'boom');
    const result = await sendToChannel(channel('wecom', { url: 'https://qy.example/hook' }), payload, fn);
    expect(result).toMatchObject({ ok: false, status: 'failed', error: 'HTTP 500' });
  });

  it('HTTP 200 + 平台业务码非零 = failed（假成功根治）', async () => {
    for (const [kind, config, text] of [
      ['wecom', { url: 'https://qy' }, '{"errcode":45009,"errmsg":"api quota exceeded"}'],
      ['feishu', { url: 'https://fs' }, '{"code":19021,"msg":"sign match fail"}'],
      ['dingtalk', { url: 'https://dd' }, '{"errcode":310000,"errmsg":"sign not match"}'],
    ] as const) {
      const { fn } = fakeFetch(200, text);
      const result = await sendToChannel(channel(kind, config), payload, fn);
      expect(result.ok, `${kind} should be failed on ${text}`).toBe(false);
      expect(result.error).toMatch(/platform error/);
    }
  });

  it('业务码为 0 / 非 JSON / 无业务码 = 照常成功', async () => {
    for (const text of ['{"errcode":0,"errmsg":"ok"}', 'not json', '{"html":"ok"}']) {
      const { fn } = fakeFetch(200, text);
      const result = await sendToChannel(channel('wecom', { url: 'https://qy' }), payload, fn);
      expect(result.ok, text).toBe(true);
    }
  });

  it('邮件缺 host/to = failed 且不抛', async () => {
    const result = await sendToChannel(channel('email', {}), payload);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('host and to');
  });

  it('邮件 = nodemailer 动态导入并带 subject/text', async () => {
    mockNodemailer.sendMail.mockClear();
    const result = await sendToChannel(
      channel('email', { host: 'smtp.example', port: 465, user: 'u', pass: 'p', to: 'a@b.c' }),
      payload,
    );
    expect(result).toMatchObject({ ok: true, output: 'mid-1' });
    expect(mockNodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'smtp.example', port: 465, secure: true, auth: { user: 'u', pass: 'p' } }),
    );
    expect(mockNodemailer.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'a@b.c', subject: 'Title', text: 'Body' }),
    );
  });
});

describe('sendChannelContent（类型闸 + 卡片 + 媒体）', () => {
  it('allowedTypes 缺省不含 card/image → failed', async () => {
    const { fn } = fakeFetch();
    const r1 = await sendChannelContent(channel('wecom', { url: 'https://qy' }), { type: 'card', content: 'x' }, fn);
    expect(r1.ok).toBe(false);
    expect(r1.error).toContain('does not allow type');
    const r2 = await sendChannelContent(channel('wecom', { url: 'https://qy' }), { type: 'image', content: 'x' }, fn);
    expect(r2.ok).toBe(false);
  });

  it('企微卡片 = template_card text_notice（键值行 + 按钮进 jump_list）', async () => {
    const { fn, calls } = fakeFetch();
    const result = await sendChannelContent(
      channel('wecom', { url: 'https://qy/hook?key=k', allowedTypes: ['card'] }),
      { type: 'card', title: 'T', content: 'C', fields: [{ key: 'k', value: 'v' }], buttons: [{ title: '看', url: 'https://x' }] },
      fn,
    );
    expect(result.ok).toBe(true);
    const body = JSON.parse(String(calls[0]!.init.body)) as { msgtype: string; template_card: Record<string, unknown> };
    expect(body.msgtype).toBe('template_card');
    expect(body.template_card).toMatchObject({
      card_type: 'text_notice',
      main_title: { title: 'T' },
      sub_title_text: 'C',
      horizontal_content_list: [{ keyname: 'k', value: 'v' }],
      jump_list: [{ title: '看', url: 'https://x' }],
      card_action: { url: 'https://x' },
    });
  });

  it('飞书应用卡片 = interactive 卡片（header + buttons）', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const responses = ['{"code":0,"tenant_access_token":"tk"}', '{"code":0}'];
    const fn = (async (input: unknown, init: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(responses[calls.length - 1] ?? '{}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await sendChannelContent(
      channel('feishu-app', { appId: 'a', appSecret: 's', allowedTypes: ['card'] }),
      { type: 'card', title: 'T', content: 'C', buttons: [{ title: '看', url: 'https://x' }] },
      fn,
      'oc_chat',
    );
    expect(result.ok).toBe(true);
    const body = JSON.parse(String(calls[1]!.init.body)) as { msg_type: string; content: string };
    expect(body.msg_type).toBe('interactive');
    const card = JSON.parse(body.content) as { header: { title: { content: string } }; elements: unknown[] };
    expect(card.header.title.content).toBe('T');
    expect(card.elements.length).toBe(2);
  });

  it('钉钉应用卡片 = sampleActionCard（单按钮）', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const responses = ['{"accessToken":"tk"}', '{}'];
    const fn = (async (input: unknown, init: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(responses[calls.length - 1] ?? '{}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await sendChannelContent(
      channel('dingtalk-app', { appId: 'a', appSecret: 's', robotCode: 'r', allowedTypes: ['card'] }),
      { type: 'card', title: 'T', content: 'C', buttons: [{ title: '看', url: 'https://x' }] },
      fn,
      'cid',
    );
    expect(result.ok).toBe(true);
    const body = JSON.parse(String(calls[1]!.init.body)) as { msgKey: string; msgParam: string };
    expect(body.msgKey).toBe('sampleActionCard');
    expect(JSON.parse(body.msgParam)).toMatchObject({ title: 'T', singleTitle: '看', singleURL: 'https://x' });
  });

  it('邮件卡片 = HTML 正文（html: true）', async () => {
    mockNodemailer.sendMail.mockClear();
    const result = await sendChannelContent(
      channel('email', { host: 'smtp.example', to: 'a@b.c', allowedTypes: ['card'] }),
      { type: 'card', title: 'T', content: 'C', buttons: [{ title: '看', url: 'https://x' }] },
    );
    expect(result.ok).toBe(true);
    const sent = mockNodemailer.sendMail.mock.calls[0]![0] as { html: string };
    expect(sent.html).toContain('<h3');
    expect(sent.html).toContain('href="https://x"');
  });

  it('企微图片 = 上传拿 media_id → 发 image 消息；超限先拒', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weave-notify-'));
    const small = join(dir, 'a.png');
    writeFileSync(small, Buffer.from('png'));
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const responses = ['{"errcode":0,"media_id":"m1"}', '{"errcode":0}'];
    const fn = (async (input: unknown, init: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(responses[calls.length - 1] ?? '{}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await sendChannelContent(
      channel('wecom', { url: 'https://qy/hook?key=k', allowedTypes: ['image'] }),
      { type: 'image', content: 'x', attachments: [small] },
      fn,
    );
    expect(result.ok).toBe(true);
    expect(calls[0]!.url).toContain('upload_media?key=k&type=image');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ msgtype: 'image', image: { media_id: 'm1' } });
    rmSync(dir, { recursive: true, force: true });
  });

  it('图片后缀不在白名单（企微只收 JPG/PNG）= failed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weave-notify-'));
    const gif = join(dir, 'a.gif');
    writeFileSync(gif, Buffer.from('gif'));
    const { fn } = fakeFetch();
    const result = await sendChannelContent(
      channel('wecom', { url: 'https://qy/hook?key=k', allowedTypes: ['image'] }),
      { type: 'image', content: 'x', attachments: [gif] },
      fn,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('JPG/PNG');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('sendEmailDirect（通用邮件）', () => {
  it('override 覆盖收件人 + 附件 + HTML（text 为剥标签降级）', async () => {
    mockNodemailer.sendMail.mockClear();
    const result = await sendEmailDirect(
      { host: 'smtp.example', to: 'default@b.c', allowedToDomain: 'b.c' },
      payload,
      { to: 'x@b.c', cc: 'y@b.c', html: true, attachments: ['C:/tmp/report.pdf'] },
    );
    expect(result).toMatchObject({ ok: true });
    expect(mockNodemailer.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'x@b.c',
        cc: 'y@b.c',
        html: 'Body',
        text: 'Body',
        attachments: [{ path: 'C:/tmp/report.pdf' }],
      }),
    );
  });

  it('收件人越 allowedToDomain 白名单 = failed 不发', async () => {
    mockNodemailer.sendMail.mockClear();
    const result = await sendEmailDirect(
      { host: 'smtp.example', to: 'a@b.c', allowedToDomain: 'b.c' },
      payload,
      { to: 'x@other.com' },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('allowed domain');
    expect(mockNodemailer.sendMail).not.toHaveBeenCalled();
  });

  it('白名单空 = 不限；分号/逗号多收件人逐个判', () => {
    const cfg = { allowedToDomain: 'Company.COM' };
    expect(emailRecipientAllowed(cfg, 'a@company.com')).toBe(true);
    expect(emailRecipientAllowed(cfg, 'a@company.com; b@company.com')).toBe(true);
    expect(emailRecipientAllowed(cfg, 'a@company.com,x@other.com')).toBe(false);
    expect(emailRecipientAllowed({ to: 'a@b.c' }, 'anyone@anywhere.io')).toBe(true);
  });
});
