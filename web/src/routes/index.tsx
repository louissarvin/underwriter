import { createFileRoute } from '@tanstack/react-router'
import { AttestSteps } from '@/components/home/AttestSteps'
import { CasesLead } from '@/components/home/CasesLead'
import { Faq } from '@/components/home/Faq'
import { FeatureCarousel } from '@/components/home/FeatureCarousel'
import { Hero } from '@/components/home/Hero'
import { NightBook } from '@/components/home/NightBook'
import { ReturnsLead } from '@/components/home/ReturnsLead'
import { StatsStrip } from '@/components/home/StatsStrip'
import { VerdictCards } from '@/components/home/VerdictCards'

export const Route = createFileRoute('/')({ component: Home })

function Home() {
  return (
    <>
      <Hero />
      <CasesLead />
      <StatsStrip />
      <FeatureCarousel />
      <NightBook />
      <ReturnsLead />
      <VerdictCards />
      <AttestSteps />
      <Faq />
    </>
  )
}
