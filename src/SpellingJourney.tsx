import { useEffect, useState } from 'react'
import { LockKeyhole, SpellCheck, BookOpen, Headphones, ChartNoAxesColumn } from 'lucide-react'
import { supabase } from './lib/supabase'
import SpellingPractice from './SpellingPractice'

type SpellingList = {
  id: string
  grade_code: string
  grade_label: string
  grade_order: number
  list_number: number
  title: string
  target_word_count: number
  cefr_reference: string | null
  skill_focus: string | null
  common_core_standards: string[]
}

type Progress = { list_id: string; attempts_count: number; best_score: number; is_unlocked: boolean; is_passed: boolean; passed_at: string | null }
type ListStatus = SpellingList & { available_words: number; practiced_words: number; mastered_words: number; progress?: Progress }

type Props = { studentSessionToken?: string }

// Short student-facing labels; detailed curriculum metadata remains available for teachers.
function studentListTitle(list: SpellingList) {
  if (list.grade_label === 'Lower Elementary') return [
    'Everyday Words & Phonics', 'Vowel Teams & Longer Words',
    'Consonant Clusters', 'Clusters & Useful Words',
  ][list.list_number - 1] || 'Spelling Practice'
  return list.title
}
function studentSkillFocus(list: SpellingList) {
  if (list.grade_label === 'Lower Elementary') return [
    'Everyday words and basic spelling patterns', 'Vowel teams and longer words',
    'Consonant clusters and oo sounds', 'Advanced clusters and useful words',
  ][list.list_number - 1] || 'Build spelling skills'
  return list.skill_focus
}

export default function SpellingJourney({ studentSessionToken }: Props) {
  const [lists, setLists] = useState<ListStatus[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [activeList, setActiveList] = useState<ListStatus | null>(null)
  const [activeMode, setActiveMode] = useState<'progress' | 'practice' | 'test'>('practice')
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    let active = true
    async function load() {
      setLoading(true)
      setError('')
      const { data: curriculum, error: curriculumError } = await supabase
        .from('spelling_curriculum_lists')
        .select('id, grade_code, grade_label, grade_order, list_number, title, target_word_count, cefr_reference, skill_focus, common_core_standards')
        .eq('is_published', true)
        .order('grade_order')
        .order('list_number')

      if (curriculumError) {
        if (active) { setError('Spelling lists could not be loaded. Please try again later.'); setLoading(false) }
        return
      }

      const { data: words, error: wordsError } = await supabase
        .from('spelling_word_bank')
        .select('list_id')
        .eq('is_published', true)

      if (wordsError) {
        if (active) { setError('The spelling word bank could not be loaded. Please try again later.'); setLoading(false) }
        return
      }

      const { data: progressData } = await supabase.functions.invoke('spelling-assessment', { body: { action: 'get_progress', ...(studentSessionToken ? { session_token: studentSessionToken } : {}) } })
      const progressByList = new Map<string, Progress>((progressData?.progress || []).map((item: Progress) => [item.list_id, item] as [string, Progress]))
      const wordProgress = progressData?.list_word_stats || {}
      const counts = (words || []).reduce<Record<string, number>>((acc, row) => {
        acc[row.list_id] = (acc[row.list_id] || 0) + 1
        return acc
      }, {})

      if (active) {
        const orderedLists = curriculum || []
        setLists(orderedLists.map((list: SpellingList, index: number) => {
          const savedProgress = progressByList.get(list.id)
          const previousList = index > 0 ? orderedLists[index - 1] : null
          const previousPassed = previousList
            ? Boolean(progressByList.get(previousList.id)?.is_passed)
            : false
          // Derive the next unlock from the previous list's saved pass result.
          // This repairs older/missing is_unlocked rows without changing stored scores.
          const isUnlocked = index === 0 || Boolean(savedProgress?.is_unlocked) || previousPassed
          return {
            ...list,
            available_words: counts[list.id] || 0,
            practiced_words: Number(wordProgress[list.id]?.practiced || 0),
            mastered_words: Number(wordProgress[list.id]?.mastered || 0),
            progress: savedProgress
              ? { ...savedProgress, is_unlocked: isUnlocked }
              : { list_id: list.id, attempts_count: 0, best_score: 0, is_unlocked: isUnlocked, is_passed: false, passed_at: null },
          }
        }))
        setLoading(false)
      }
    }
    void load()
    return () => { active = false }
  }, [refreshKey, studentSessionToken])

  if (activeList) return <SpellingPractice list={activeList} studentSessionToken={studentSessionToken} initialMode={activeMode} onBack={() => { setActiveList(null); setRefreshKey(value => value + 1) }} />

  return (
    <section className="spelling-journey-panel">
      <div className="spelling-journey-heading">
        <div>
          <span className="student-kicker">SELF-PACED MASTERY</span>
          <h3><SpellCheck size={20}/> Spelling Journey</h3>
          <p>Build spelling confidence one list at a time.</p>
        </div>
      </div>
      {loading ? <p className="spelling-state">Loading spelling lists…</p> :
        error ? <p className="spelling-state error">{error}</p> :
        lists.length === 0 ? <div className="spelling-state"><LockKeyhole size={17}/> Spelling lists are being prepared. Your first lists will appear here when they are published.</div> :
        <div className="spelling-list-grid spelling-list-grid-mini">
          {lists.map(list => {
            const target = Math.max(0, Number(list.target_word_count) || 0)
            const mastered = list.mastered_words
            const practiced = list.practiced_words
            const unlocked = Boolean(list.progress?.is_unlocked)
            const passed = Boolean(list.progress?.is_passed)
            const ready = list.available_words >= 25
            const status = passed ? 'Passed' : unlocked ? 'Active' : 'Locked'
            return <article className={`spelling-list-card spelling-list-card-mini ${passed ? 'is-passed' : unlocked ? 'is-active' : 'is-locked'}`} key={list.id}>
              <div className="spelling-mini-top"><div><b>{list.grade_label}</b><span>List {list.list_number}</span></div><span className={`spelling-status-pill ${passed ? "status-passed" : unlocked ? "status-active" : "status-locked"}`}>{status}</span></div>
              <strong title={studentListTitle(list)}>{studentListTitle(list)}</strong>
              {list.cefr_reference && <div className="spelling-mastery-label"><span>CEFR: {list.cefr_reference}</span></div>}
              {studentSkillFocus(list) && <p className="spelling-journey-note">{studentSkillFocus(list)}</p>}
              <div className="spelling-mastery-label"><span>{practiced}/{target} practised · {mastered} mastered</span></div>
              <div className="spelling-mastery-track spelling-dual-track"><span className="spelling-practised-fill" style={{width:(target ? practiced/target*100 : 0)+'%'}}/><span className="spelling-mastered-fill" style={{width:(target ? mastered/target*100 : 0)+'%'}}/></div>
              <div className="spelling-card-actions spelling-card-actions-three">
                <button onClick={()=>{setActiveList(list);setActiveMode('progress')}} disabled={!unlocked || !ready}><ChartNoAxesColumn size={12}/>Progress</button>
                <button onClick={()=>{setActiveList(list);setActiveMode('practice')}} disabled={!unlocked || !ready}><BookOpen size={12}/>Practice</button>
                <button onClick={()=>{setActiveList(list);setActiveMode('test')}} disabled={!unlocked || !ready}><Headphones size={12}/>Test</button>
              </div>
            </article>
          })}
        </div>
      }
      <p className="spelling-journey-note">Master each word through practice. Pass the test with at least 24 out of 25 correct answers to unlock the next list.</p>
    </section>
  )
}
