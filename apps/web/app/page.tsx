import { redirect } from 'next/navigation';

/** The Email tracker is the home page. */
export default function Home() {
  redirect('/tracker');
}
