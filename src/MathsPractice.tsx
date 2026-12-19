import { useEffect, useRef, useState } from 'react'

type Props = { sessionToken: string }

export default function MathsPractice({ sessionToken }: Props) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [status, setStatus] = useState('Connecting to your student account…')

  function sendSession() {
    frame.current?.contentWindow?.postMessage(
      { type: 'MYEDU_MATHS_SESSION', sessionToken },
      window.location.origin,
    )
  }

  useEffect(() => {
    function receive(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow) return
      if (event.data?.type === 'MYEDU_MATHS_CONNECTED') setStatus('Progress is connected and saved to your account.')
      if (event.data?.type === 'MYEDU_MATHS_ERROR') setStatus('Account sync is unavailable. Your work may not be saved yet.')
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [])

  return (
    <section className="maths-practice-shell">
      <div className="management-notice info" role="status">{status}</div>
      <iframe
        ref={frame}
        title="Fraction Mastery mathematics practice"
        src={import.meta.env.BASE_URL + 'fraction-mastery.html'}
        onLoad={sendSession}
        style={{ width: '100%', minHeight: '1100px', border: 0, borderRadius: 16, background: '#f4f7fb' }}
      />
    </section>
  )
}
