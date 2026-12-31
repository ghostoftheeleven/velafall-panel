import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { api } from '../api';
import { profile } from '../features/core';
import * as slots from '../features/core/views';
import { guideSections } from '../components/documentation';
import { clearClientModule, syncClientModule } from './modules';

// Use the production host with an initially empty registry. Only the server URL
// is resolved by the test runner to the built, unmodified module from Plugins.
vi.mock('./module-source', () => ({
  importModule: () => import('virtual:compiled-client'),
}));
vi.mock('#profile/index', () => import('../features/core'));
vi.mock('#profile/guide', () => import('../features/core/guide'));

it('подключает и убирает API, экраны, документацию и стили без перезагрузки приложения', async () => {
  const descriptor = {id:'vpn',version:'1.0.0',digest:'a'.repeat(64),owners:['vless-reality']};
  const getServers = api.getServers;
  const styles = () => document.head.querySelectorAll('style').length;
  const before = styles();
  const guides = () => guideSections().map(s => s.id);
  try {
    expect(api.getSubscribers).toBeUndefined();
    expect(slots.Workspace).toBeUndefined();
    expect(guides()).not.toContain('bridges');
    await syncClientModule(descriptor, () => false);
    expect(api.getSubscribers).toBeUndefined();
    await expect(syncClientModule({...descriptor,digest:'not-a-sha'},() => true)).rejects.toThrow();
    await syncClientModule(descriptor, () => true);
    expect(api.getServers).toBe(getServers);
    expect(typeof api.getSubscribers).toBe('function');
    expect(profile.extensionFor?.('amneziawg')).toBeUndefined();
    expect(profile.extensionFor?.('vless-reality')?.protocol).toBe('vless');
    expect(profile.providerMenu?.('vless-reality')?.map(s => s.id)).toContain('subscribers');
    expect(guides()).toContain('bridges');
    expect(slots.Workspace).toBeTypeOf('function');
    const Choose = slots.ChooseProfile!;
    render(<Choose plugin={{id:'vless-reality'}} servers={[
      {id:1,host:'one.test',name:'New',has_ssh_password:true},
      {id:2,host:'two.test',name:'Busy',has_ssh_password:true,protocol:'awg'},
    ]} />);
    expect(screen.getByRole('option',{name:/one.test/})).toBeVisible();
    expect(screen.queryByRole('option',{name:/two.test/})).toBeNull();
    await syncClientModule({...descriptor,owners:['amneziawg','vless-reality']}, () => true);
    expect(profile.extensionFor?.('amneziawg')?.protocol).toBe('awg');
    expect(styles()).toBe(before+1);
    const style = document.head.querySelector('style[data-plugin-module]');
    expect(style?.textContent).toMatch(/^@layer components\.plugin-utilities \{/);
    expect(style?.textContent).toContain('.hidden {');
    await syncClientModule(undefined, () => true);
    expect(guides()).not.toContain('bridges');
    expect(slots.Workspace).toBeUndefined();
    expect(api.getSubscribers).toBeUndefined();
    expect(api.getServers).toBe(getServers);
    expect(styles()).toBe(before);
  } finally { clearClientModule(); }
});
