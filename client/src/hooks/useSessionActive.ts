import { createContext, useContext } from 'react';

/** Между запросами одной операции проверяем, что инициировавший её вход ещё действует. */
export const SessionActiveContext = createContext<() => boolean>(() => true);
export const useSessionActive = () => useContext(SessionActiveContext);
