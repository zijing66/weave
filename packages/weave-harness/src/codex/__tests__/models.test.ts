import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCodexSessionModels } from '../models.js';

const CATALOG = {
  models: [
    {
      slug: 'gpt-6.2-astra',
      display_name: 'GPT-6.2-Astra',
      default_reasoning_level: 'low',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
      visibility: 'list',
    },
    {
      slug: 'ftm',
      display_name: 'ftm',
      default_reasoning_level: 'high',
      supported_reasoning_levels: [{ effort: 'high' }],
    },
    { slug: 'gpt-reserve', display_name: 'Reserve', visibility: 'hide', supported_reasoning_levels: [] },
  ],
};

const withTempHome = (fn: (home: string) => Promise<void>): Promise<void> => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-models-test-'));
  return fn(home).finally(() => fs.rmSync(home, { recursive: true, force: true }));
};

describe('codex 会话模型目录（宿主目录文件）', () => {
  it('官方登录：读 models_cache.json，隐藏项不列，带各模型档位与默认档', async () => {
    await withTempHome(async (home) => {
      const codexHome = path.join(home, '.codex');
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-6.2-astra"\n');
      fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify(CATALOG));
      const surface = createCodexSessionModels();
      const models = await surface.list({ homedir: home });
      expect(models).toEqual([
        { alias: 'gpt-6.2-astra', actual: 'GPT-6.2-Astra', effortLevels: ['low', 'high'], defaultEffort: 'low' },
        { alias: 'ftm', actual: 'ftm', effortLevels: ['high'], defaultEffort: 'high' },
      ]);
    });
  });

  it('自定义 provider：只认 model_catalog_json（相对 CODEX_HOME 解析），不读官方缓存', async () => {
    await withTempHome(async (home) => {
      const codexHome = path.join(home, '.codex');
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify(CATALOG));
      const surface = createCodexSessionModels();

      fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model_provider = "custom"\n');
      await expect(surface.list({ homedir: home })).resolves.toBeNull();

      fs.writeFileSync(path.join(codexHome, 'catalog.json'), JSON.stringify({ models: [CATALOG.models[1]!] }));
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        'model_provider = "custom"\nmodel_catalog_json = "catalog.json"\n',
      );
      await expect(surface.list({ homedir: home })).resolves.toEqual([
        { alias: 'ftm', actual: 'ftm', effortLevels: ['high'], defaultEffort: 'high' },
      ]);
    });
  });

  it('目录文件变了即失效（缓存按文件指纹）', async () => {
    await withTempHome(async (home) => {
      const codexHome = path.join(home, '.codex');
      fs.mkdirSync(codexHome, { recursive: true });
      const config = path.join(codexHome, 'config.toml');
      const catalog = path.join(codexHome, 'catalog.json');
      fs.writeFileSync(config, 'model_provider = "custom"\nmodel_catalog_json = "catalog.json"\n');
      fs.writeFileSync(catalog, JSON.stringify({ models: [CATALOG.models[1]!] }));
      const surface = createCodexSessionModels();
      await expect(surface.list({ homedir: home })).resolves.toHaveLength(1);
      fs.writeFileSync(catalog, JSON.stringify({ models: [CATALOG.models[1]!, CATALOG.models[0]!] }));
      await expect(surface.list({ homedir: home })).resolves.toHaveLength(2);
    });
  });
});
