import Link from 'next/link';

export default function NotFound() {
  return <main className="wrap" style={{ padding: '1rem' }}><h1>Not found</h1><p>That page does not exist, or it is not yours to see.</p><p><Link className="btn" href="/">Home</Link></p></main>;
}
