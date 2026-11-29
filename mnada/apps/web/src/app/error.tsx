'use client';

/** Whatever went wrong, a person sees one calm message. Details stay in the server logs. */
export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="wrap" style={{ padding: '1rem' }}>
      <h1>Something went wrong</h1>
      <p className="flash err" role="alert">We could not show this page. Nothing was changed by viewing it.</p>
      <p><button onClick={reset}>Try again</button> <a className="btn secondary" href="/">Home</a></p>
    </main>
  );
}
