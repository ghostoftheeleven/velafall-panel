/** The service exposes only the active module at its verified digest. */
export function importModule(digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Проверьте контрольную сумму модуля');
  const url = '/plugin-modules/' + digest;
  return import(/* @vite-ignore */ url);
}
