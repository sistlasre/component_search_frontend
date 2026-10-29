import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import { apiService, getExistingSessionId, getOrCreateSessionId } from '../services/userManagementService';

const SessionContext = createContext();

export const SessionProvider = ({ children }) => {
  const [sessionId, setSessionId] = useState(getExistingSessionId);
  const registrationRef = useRef(null);

  // Register only when shopping needs a session. Share concurrent calls and
  // retain successful registration for this mount; failed calls can retry.
  const ensureSession = useCallback(() => {
    if (!registrationRef.current) {
      const id = getOrCreateSessionId();
      setSessionId(id);
      registrationRef.current = (async () => {
        try {
          await apiService.ensureSession();
        } catch (err) {
          registrationRef.current = null;
          // eslint-disable-next-line no-console
          console.warn('Session registration failed:', err?.message || err);
        }
        return id;
      })();
    }
    return registrationRef.current;
  }, []);

  return (
    <SessionContext.Provider value={{ sessionId, ensureSession }}>
      {children}
    </SessionContext.Provider>
  );
};

export const useSession = () => {
  const ctx = useContext(SessionContext);
  if (!ctx) {
    throw new Error('useSession must be used within a SessionProvider');
  }
  return ctx;
};
