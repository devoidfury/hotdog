import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import fsSync from 'node:fs';
import path from 'node:path';
import { ReadTool } from '../../src/extensions/core-tools/read.ts';
import { resultStr, tmpDir, toolCtx, cleanupDir } from '../helpers.ts';

let dir: string;

beforeAll(() => {
  dir = tmpDir();
});

afterAll(() => {
  cleanupDir(dir);
});

// ── Tool Definition ─────────────────────────────────────────────────────────

describe('ReadTool.toToolDef', () => {
  it('returns a tool definition with correct name', () => {
    const def = new ReadTool({ readLimit: 500, maxImageSize: 102400 }).toToolDef();
    expect(def.type).toBe('function');
    expect(def.function.name).toBe('read');
  });

  it('requires only path', () => {
    const def = new ReadTool({ readLimit: 500, maxImageSize: 102400 }).toToolDef();
    expect(def.function.parameters.required).toEqual(['path']);
  });

  it('has optional limit and offset', () => {
    const def = new ReadTool({ readLimit: 500, maxImageSize: 102400 }).toToolDef();
    const props = def.function.parameters.properties as Record<string, { type?: string }>;
    expect(props.limit!.type).toBe('integer');
    expect(props.offset!.type).toBe('integer');
    expect(props.type).toBeUndefined();
  });
});


// ── execute: read lines ─────────────────────────────────────────────────────

describe('ReadTool.execute — read lines', () => {
  it('reads entire file by default', async () => {
    const filePath = path.join(dir, 'file.txt');
    fsSync.writeFileSync(filePath, 'line1\nline2\nline3');

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'file.txt' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toBe('line1\nline2\nline3');
  });

  it('respects limit', async () => {
    const filePath = path.join(dir, 'file.txt');
    fsSync.writeFileSync(filePath, 'line1\nline2\nline3\nline4\nline5');

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'file.txt', limit: 2 },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toBe('line1\nline2');
  });

  it('respects offset', async () => {
    const filePath = path.join(dir, 'file.txt');
    fsSync.writeFileSync(filePath, 'line1\nline2\nline3\nline4');

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'file.txt', offset: 2, limit: 2 },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toBe('line3\nline4');
  });

  it('handles offset beyond file length', async () => {
    const filePath = path.join(dir, 'file.txt');
    fsSync.writeFileSync(filePath, 'line1\nline2');

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'file.txt', offset: 10 },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toContain('offset 10 is beyond end');
    expect(resultStr(result)).toContain('[empty]');
  });

  it('handles empty file', async () => {
    const filePath = path.join(dir, 'file.txt');
    fsSync.writeFileSync(filePath, '');

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'file.txt' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toBe('');
  });

  it('handles single line file', async () => {
    const filePath = path.join(dir, 'file.txt');
    fsSync.writeFileSync(filePath, 'only line');

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'file.txt' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toBe('only line');
  });

  // ── large-file streaming (above the 1MB whole-read threshold) ──

  it('streams a large file: correct window, total, and showing', async () => {
    const filePath = path.join(dir, 'big.log');
    const lineCount = 150000;
    // ~1.35MB, above STREAM_READ_THRESHOLD: must not slurp the whole file.
    const content = Array.from({ length: lineCount }, () => 'xxxxxxxx').join('\n') + '\n';
    fsSync.writeFileSync(filePath, content);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'big.log', offset: 100, limit: 3 },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toBe('xxxxxxxx\nxxxxxxxx\nxxxxxxxx');
    // split("\n") semantics: the trailing newline yields one empty final line.
    expect(result.metadata?.get('total_lines')).toBe(String(lineCount + 1));
    expect(result.metadata?.get('showing')).toBe(`101-103 (of ${lineCount + 1} total)`);
  });

  it('bounds an unterminated line in a file above the streaming threshold', async () => {
    const filePath = path.join(dir, 'unterminated.log');
    const fileSize = 2 * 1024 * 1024 + 123;
    const prefix = 'x'.repeat(1024 * 1024 - 1) + '😀';
    fsSync.writeFileSync(filePath, prefix + 'y'.repeat(fileSize - Buffer.byteLength(prefix)));

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'unterminated.log' },
      toolCtx({ workspaceRoots: [dir] })
    );

    const output = resultStr(result);
    expect(output.length).toBeLessThan(1024 * 1024 + 200);
    expect(output).toContain('line truncated');
    expect(output).toContain('per-line cap 1048576 bytes');
    expect(output).not.toContain('\uFFFD');
    expect(output.split('\n')).toHaveLength(1);
    expect(result.metadata?.get('total_lines')).toBe('1');
    expect(result.metadata?.get('showing')).toBe('1-1 (of 1 total)');
    expect(result.metadata?.get('truncated')).toBe('true');
    expect(result.metadata?.get('max_line_bytes')).toBe('1048576');
  });

  it('streams a large file: offset beyond end reports the true total', async () => {
    const filePath = path.join(dir, 'big.log');
    const lineCount = 150000;
    const content = Array.from({ length: lineCount }, () => 'xxxxxxxx').join('\n') + '\n';
    fsSync.writeFileSync(filePath, content);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'big.log', offset: lineCount + 1 },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toContain(`offset ${lineCount + 1} is beyond end`);
    expect(result.metadata?.get('total_lines')).toBe(String(lineCount + 1));
  });
});

// ── execute: directory listing ──────────────────────────────────────────────

describe('ReadTool.execute — directory listing', () => {
  it('lists directory contents at depth 1', async () => {
    fsSync.writeFileSync(path.join(dir, 'a.txt'), 'a');
    fsSync.writeFileSync(path.join(dir, 'b.txt'), 'b');
    fsSync.mkdirSync(path.join(dir, 'subdir'));

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: '.' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toContain('is a directory');
    expect(resultStr(result)).toContain('a.txt');
    expect(resultStr(result)).toContain('b.txt');
    expect(resultStr(result)).toContain('subdir/');
  });
});

// ── execute: error cases ────────────────────────────────────────────────────

describe('ReadTool.execute — error cases', () => {
  it('throws AssistantRetryableError on file not found', async () => {
    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    await expect(
      tool.execute({ path: 'nonexistent.txt' }, toolCtx({ workspaceRoots: [dir] }))
    ).rejects.toThrow(/File not found/);
  });

  it('returns error on invalid JSON input', async () => {
    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute('not json', toolCtx({ workspaceRoots: [dir] }));
    expect(resultStr(result)).toContain('Error parsing arguments');
  });

  it('returns error on missing path', async () => {
    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute({ limit: 10 }, toolCtx({ workspaceRoots: [dir] }));
    expect(resultStr(result)).toContain('Error parsing arguments');
  });

  it('rejects path outside cwd boundary', async () => {
    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: '/etc/passwd' },
      toolCtx({ workspaceRoots: [dir] })
    );
    expect(resultStr(result)).toContain('Path escape rejected');
  });

  it('handles input as string JSON', async () => {
    const filePath = path.join(dir, 'file.txt');
    fsSync.writeFileSync(filePath, 'hello world');

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      JSON.stringify({ path: 'file.txt' }),
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(resultStr(result)).toBe('hello world');
  });
});

// ── execute: image files ────────────────────────────────────────────────────

describe('ReadTool.execute — image files', () => {
  /**
   * Minimal valid PNG file (1x1 transparent pixel).
   */
  const MINIMAL_PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6260000000020001978304000000000049454e44ae426082',
    'hex',
  );

  /**
   * Minimal valid JPEG file (1x1 white pixel).
   */
  const MINIMAL_JPEG = Buffer.from(
    'ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c28222e232837292c30313434341f27393d3c32363c3e3f3f3f3f3f3f3f3f3f3f3f3f3f3f3ffc0000b080001000101011100ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc4001f100002010303020403050504040000017d0102030405060708090a0bffc4001f000003010101010101010101010101000000000102030405060708090a0bffc4001f1000030101010101010101010100000000000102030405060708090a0bffd9',
    'hex',
  );

  it('reads PNG file and returns image', async () => {
    const filePath = path.join(dir, 'test.png');
    fsSync.writeFileSync(filePath, MINIMAL_PNG);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'test.png' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(result.success).toBe(true);
    expect(result.output).toContain('test.png');
    expect(result.output).toContain('image/png');
    expect(result.images).toEqual([
      {
        type: 'image_url',
        mimeType: 'image/png',
        data: MINIMAL_PNG.toString('base64'),
      },
    ]);
  });

  for (const ext of ['jpg', 'jpeg']) {
    it(`reads JPEG file (.${ext}) and returns image`, async () => {
      const filePath = path.join(dir, `test.${ext}`);
      fsSync.writeFileSync(filePath, MINIMAL_JPEG);

      const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
      const result = await tool.execute(
        { path: `test.${ext}` },
        toolCtx({ workspaceRoots: [dir] })
      );

      expect(result.success).toBe(true);
      expect(result.output).toContain(`test.${ext}`);
      expect(result.output).toContain('image/jpeg');
      expect(result.images).toEqual([
        {
          type: 'image_url',
          mimeType: 'image/jpeg',
          data: MINIMAL_JPEG.toString('base64'),
        },
      ]);
    });
  }

  it('reads WebP file and returns image', async () => {
    // Minimal WebP (RIFF container with VP8 bitstream)
    const webp = Buffer.from(
      '524946461a000000574542505650380a00000001000100000100407200000000405249464600000000',
      'hex',
    );
    const filePath = path.join(dir, 'test.webp');
    fsSync.writeFileSync(filePath, webp);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'test.webp' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(result.success).toBe(true);
    expect(result.output).toContain('test.webp');
    expect(result.output).toContain('image/webp');
    expect(result.images).toEqual([
      {
        type: 'image_url',
        mimeType: 'image/webp',
        data: webp.toString('base64'),
      },
    ]);
  });

  it('reads .base64 file and returns image with text content', async () => {
    const base64Content = 'SGVsbG8gV29ybGQh'; // "Hello World!" in base64
    const filePath = path.join(dir, 'data.base64');
    fsSync.writeFileSync(filePath, base64Content);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'data.base64' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(result.success).toBe(true);
    expect(result.images).toEqual([
      {
        type: 'image_url',
        mimeType: 'application/octet-stream',
        data: base64Content,
      },
    ]);
  });

  it('handles uppercase extensions', async () => {
    const filePath = path.join(dir, 'test.PNG');
    fsSync.writeFileSync(filePath, MINIMAL_PNG);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'test.PNG' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(result.success).toBe(true);
    expect(result.images).toBeDefined();
    expect((result.images![0] as { mimeType: string }).mimeType).toBe('image/png');
  });

  it('includes file size in metadata', async () => {
    const filePath = path.join(dir, 'test.png');
    fsSync.writeFileSync(filePath, MINIMAL_PNG);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'test.png' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(result.metadata!.get('size')).toBe(String(MINIMAL_PNG.length));
    expect(result.metadata!.get('mime_type')).toBe('image/png');
  });

  it('reads image with absolute path', async () => {
    const filePath = path.join(dir, 'test.png');
    fsSync.writeFileSync(filePath, MINIMAL_PNG);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: filePath },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(result.success).toBe(true);
    expect(result.images).toBeDefined();
    expect((result.images![0] as { mimeType: string }).mimeType).toBe('image/png');
  });

  it('rejects path outside cwd boundary for images', async () => {
    const filePath = path.join(dir, 'test.png');
    fsSync.writeFileSync(filePath, MINIMAL_PNG);

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: filePath },
      toolCtx({ workspaceRoots: ['/tmp/restricted'] })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('Path escape rejected');
  });

  it('text files are not treated as images', async () => {
    const filePath = path.join(dir, 'file.txt');
    fsSync.writeFileSync(filePath, 'hello world');

    const tool = new ReadTool({ readLimit: 500, maxImageSize: 102400 });
    const result = await tool.execute(
      { path: 'file.txt' },
      toolCtx({ workspaceRoots: [dir] })
    );

    expect(result.success).toBe(true);
    expect(result.output).toBe('hello world');
    expect(result.images).toBeNull();
  });
});
