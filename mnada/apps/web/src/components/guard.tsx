import { Shell } from './shell';
import { type Role, type Session, hasAny } from '@/lib/session';

export const Forbidden = ({ session }: { session: Session }) => <Shell session={session}><h1>Not available to you</h1><p className="flash err" role="alert">Your role does not include this page.</p></Shell>;
export const allowed = (s: Session, ...roles: Role[]) => hasAny(s, ...roles);
