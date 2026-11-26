import Link from 'next/link'

export default function LegacyAuth() {
  return (
    <main className='mx-auto max-w-md px-6 py-20 text-center'>
      <p>此授权入口已停用，请通过本站登录页面登录。</p>
      <Link href='/sign-in' className='mt-4 inline-block text-indigo-600'>
        前往登录
      </Link>
    </main>
  )
}

export function getServerSideProps({ res }) {
  res.statusCode = 410
  res.setHeader('Cache-Control', 'private, no-store, max-age=0')
  return { props: {} }
}
