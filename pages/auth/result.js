import Link from 'next/link'

/** Never reflect the old query string, which may contain an OAuth token. */
export default function LegacyAuthResult() {
  return (
    <main className='mx-auto max-w-md px-6 py-20 text-center'>
      <p>请通过本站登录页面登录。</p>
      <Link href='/sign-in' className='mt-4 inline-block text-indigo-600'>
        前往登录
      </Link>
    </main>
  )
}

export function getStaticProps() {
  return { props: {} }
}
