'use client';
import { useActionState, type ComponentProps, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { IDLE, type ActionState } from '@/lib/action-state';
import { Button } from './ui';

/** Form bound to a server action returning {ok,error,message}; renders the result inline. */
export function ActionForm({
  action,
  children,
  className,
}: {
  action: (prev: ActionState, fd: FormData) => Promise<ActionState>;
  children: ReactNode;
  className?: string;
}) {
  const [state, formAction] = useActionState(action, IDLE);
  return (
    <form action={formAction} className={className}>
      {children}
      {state.error && <p role="alert" className="mt-1.5 text-xs text-red-600 dark:text-red-400">{state.error}</p>}
      {state.ok && state.message && <p role="status" className="mt-1.5 text-xs text-emerald-700 dark:text-emerald-400">{state.message}</p>}
    </form>
  );
}

export function SubmitButton({ children, ...p }: ComponentProps<typeof Button>) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" {...p} disabled={pending || p.disabled}>
      {pending ? 'Working...' : children}
    </Button>
  );
}
