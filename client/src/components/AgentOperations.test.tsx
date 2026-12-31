import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AgentOperations } from './AgentOperations';
import { AgentResources } from './AgentResources';
import { hostsApi, type MonitoredHost } from '../api/hosts';
import { FeedbackContext } from './ui/feedback-context';

vi.mock('../api/hosts', () => ({ hostsApi: {
  list: vi.fn(), operations: vi.fn(), beginRollout: vi.fn(), setGroupInterval: vi.fn(),
  changeRollout: vi.fn(), limits: vi.fn(), history: vi.fn(),
} }));
const agent = { kind:'agent', id: 2, name:'Riga', hostname:'lv', online:true, connected:true, serverIds:[],
  intervalSeconds: 20, desiredRevision: 1, appliedRevision: 1, lastSeen:'2026-12-30',
  update:{release:'v1.6.1', latest:'v1.6.3', available:true, state:'idle'},
  limits:{cpu:90,ram:90,disk:90},metrics:null } as const;
const linux: Extract<MonitoredHost,{kind:'agent'}> = {...agent,serverIds:[]};
const windows: MonitoredHost = { ...linux, name:'Win', id:3,metrics:{ platform:'windows',version:'1.6.1',arch:'amd64',
  uptimeSeconds:12, memoryTotalBytes:200, memoryAvailableBytes:70, load1:null, diskTotalBytes:200, diskFreeBytes:100 }};
const feedback = {confirm:vi.fn().mockResolvedValue(true), toast:vi.fn(), alert:vi.fn()};
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(hostsApi.list).mockResolvedValue([linux,windows]);
  vi.mocked(hostsApi.operations).mockResolvedValue({rollout:null, items:[{
    id:'test', action:'install', source:'job', serverId:9, hostId:2, host:'Riga', state:'unknown',
    pluginId:'rustdesk',createdAt: Date.now(), finishedAt: Date.now(),
  }]});
});

it('не отправляет команды из списка истории и не обновляет скрытые фильтром машины', async () => {
  render(<FeedbackContext.Provider value={feedback}><AgentOperations /></FeedbackContext.Provider>);
  expect(await screen.findByText(/Проверьте фактическое состояние/)).toBeVisible();
  expect(screen.getByText('Riga · №9').closest('a')).toHaveAttribute('href','#/servers/9');
  expect(hostsApi.beginRollout).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText(/Управление группой/));
  fireEvent.click(screen.getByText('Выбрать до 100'));
  fireEvent.change(screen.getByLabelText('ОС агента'), {target:{value:'Windows'}});
  fireEvent.click(screen.getByText(/Обновить поэтапно/));
  await waitFor(()=>expect(hostsApi.beginRollout).toHaveBeenCalledWith([3]));
  expect(feedback.confirm).toHaveBeenCalledOnce();
  expect(feedback.confirm.mock.calls[0][0].message).not.toContain('Riga');
});

it('показывает историю, не принимает нули за отсутствие данных и сохраняет три порога', async () => {
  vi.mocked(hostsApi.history).mockResolvedValue([{ at:Date.now(), cpu:0,ram:57,disk:30,rx:0,tx:5,swap:null,uptime:90 }]);
  render(<FeedbackContext.Provider value={feedback}><AgentResources host={linux} refresh={vi.fn()} /></FeedbackContext.Provider>);
  expect(await screen.findByText('0%')).toBeVisible();
  expect(screen.getByRole('img',{name:/ЦП · замеров 1/})).toBeVisible();
  fireEvent.click(screen.getByText('7 дн.'));
  await waitFor(()=>expect(hostsApi.history).toHaveBeenCalledWith(2,'7d'));
  fireEvent.change(screen.getByLabelText('Диск, %'), {target:{value:'83'}});
  fireEvent.click(screen.getByText('Сохранить пороги'));
  await waitFor(()=>expect(hostsApi.limits).toHaveBeenCalledWith(2,{cpu:90,ram:90,disk:83}));
});
