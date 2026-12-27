import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut as firebaseSignOut,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

const listeners = new Set<(user: { uid: string; email: string; displayName: string } | null) => void>();

function formatUser(user: User | null) {
  if (!user) return null;
  return {
    uid: user.uid,
    email: user.email || '',
    displayName: user.displayName || user.email?.split('@')[0] || 'Member',
  };
}

onAuthStateChanged(auth, (user) => {
  const formatted = formatUser(user);
  listeners.forEach((fn) => fn(formatted));
});

const famdayAuth = {
  async ready() {
    await auth.authStateReady();
    return formatUser(auth.currentUser);
  },
  getUser() {
    return formatUser(auth.currentUser);
  },
  async signIn() {
    const result = await signInWithPopup(auth, googleProvider);
    return formatUser(result.user);
  },
  async signOut() {
    await firebaseSignOut(auth);
  },
  async getIdToken() {
    await auth.authStateReady();
    if (!auth.currentUser) return null;
    return auth.currentUser.getIdToken();
  },
  onChange(fn: (user: { uid: string; email: string; displayName: string } | null) => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

declare global {
  interface Window {
    FamdayAuth?: typeof famdayAuth;
  }
}

window.FamdayAuth = famdayAuth;
