import { CircleXIcon, InfoIcon, KeyRoundIcon, Loader2Icon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { BrandMark } from '../components/BrandMark.js';
import { useBrand, useServices } from './context.js';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

/**
 * The pages around sign-in (managed login itself is Cognito's, ADR 0024): a brand panel beside
 * a narrow column with the brand, a serif heading and the state of the sign-in.
 */
function AuthLayout({ children }: { children: ReactNode }) {
  const brand = useBrand();
  return (
    <div className="grid min-h-svh bg-background text-foreground lg:grid-cols-[1.1fr_1fr]">
      <div
        aria-hidden={brand.signInImage === undefined}
        className="relative hidden overflow-hidden lg:block"
      >
        {brand.signInImage !== undefined ? (
          <>
            <img
              src={brand.signInImage}
              alt={brand.signInCaption ?? ''}
              className="absolute inset-0 h-full w-full object-cover"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/10 to-transparent" />
            {brand.signInCaption !== undefined && (
              <p className="absolute right-8 bottom-8 left-8 font-heading text-xl leading-snug text-white">
                {brand.signInCaption}
              </p>
            )}
          </>
        ) : (
          <div className="absolute inset-0 grid content-between bg-primary bg-[repeating-linear-gradient(0deg,transparent_0,transparent_31px,color-mix(in_oklab,var(--primary-foreground)_7%,transparent)_31px,color-mix(in_oklab,var(--primary-foreground)_7%,transparent)_32px)] p-12 text-primary-foreground">
            <p className="font-heading text-[160px] leading-none font-semibold opacity-10">
              {brand.shortName}
            </p>
            <div>
              <p className="max-w-md font-heading text-3xl leading-snug">
                Catalog, ingest and publish your digital collections.
              </p>
              <p className="mt-3 text-sm opacity-80">{brand.name} · Staff workspace</p>
            </div>
          </div>
        )}
      </div>
      <main className="grid place-items-center p-6 sm:p-12">
        <div className="grid w-full max-w-sm gap-6">
          <div className="flex items-center gap-3">
            <BrandMark className="size-11" />
            <div>
              <p className="font-heading text-lg leading-tight font-semibold">{brand.name}</p>
              <p className="text-sm text-muted-foreground">Staff workspace</p>
            </div>
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}

function Busy({ text }: { text: string }) {
  return (
    <AuthLayout>
      <div role="status" className="flex items-center gap-3 text-muted-foreground">
        <Loader2Icon
          aria-hidden="true"
          className="size-5 animate-spin motion-reduce:animate-none"
        />
        <p className="text-sm">{text}</p>
      </div>
    </AuthLayout>
  );
}

/** Renders `children` once a token is available; otherwise sends the user to managed login. */
export function RequireSession({ children }: { children: ReactNode }) {
  const { session } = useServices();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void session.getAccessToken().then((token) => {
      if (cancelled) return;
      if (token === undefined) {
        void session.signIn(`${window.location.pathname}${window.location.search}`);
      } else setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [session]);

  return ready ? children : <Busy text="Signing in…" />;
}

/** `/auth/callback`: finishes the code exchange, then returns where the user started. */
export function CallbackPage() {
  const { session } = useServices();
  const navigate = useNavigate();
  const [error, setError] = useState<string | undefined>();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    session.completeSignIn(new URL(window.location.href)).then(
      (returnTo) => {
        void navigate(returnTo, { replace: true });
      },
      (failure: unknown) => {
        setError(failure instanceof Error ? failure.message : 'Sign-in failed.');
      },
    );
  }, [session, navigate]);

  if (error === undefined) return <Busy text="Completing sign-in…" />;
  return (
    <AuthLayout>
      <h1 className="font-heading text-2xl font-semibold tracking-tight">
        Sign-in did not complete
      </h1>
      <Alert variant="destructive">
        <CircleXIcon aria-hidden="true" />
        <AlertTitle>The sign-in link could not be used</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
        <AlertAction>
          <Button variant="outline" size="sm" onClick={() => void session.signIn('/')}>
            Sign in again
          </Button>
        </AlertAction>
      </Alert>
    </AuthLayout>
  );
}

/** `/signed-out`: where managed login returns after sign-out. */
export function SignedOutPage() {
  const { session } = useServices();
  const brand = useBrand();
  return (
    <AuthLayout>
      <div>
        <h1 className="font-heading text-2xl font-semibold tracking-tight">You are signed out</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Sign-in goes through your library’s account; this app never sees your password.
        </p>
      </div>
      <Alert variant="info">
        <InfoIcon aria-hidden="true" />
        <AlertTitle>Signed out on this device</AlertTitle>
        <AlertDescription>
          You have signed out of the {brand.name} staff interface.
        </AlertDescription>
      </Alert>
      <Button size="lg" className="w-full" onClick={() => void session.signIn('/')}>
        <KeyRoundIcon aria-hidden="true" />
        Sign in
      </Button>
      <p className="text-xs text-muted-foreground">
        Roles come from your group: viewers read, editors catalog and ingest, admins also delete.
      </p>
    </AuthLayout>
  );
}
