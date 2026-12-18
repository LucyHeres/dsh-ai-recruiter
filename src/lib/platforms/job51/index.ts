import type { RecruitmentPlatform } from '../types.js'
import { job51Definition } from './definition.js'
import { job51CandidateTextIdentity, job51DetailCandidateIdentity } from './candidate-identity.js'
import { job51ListProfile } from './list-profile.js'
import { JOB51_RECOMMENDATION_ROUTE, JOB51_SEARCH_ROUTE, Job51PositionRoute } from './position-route.js'
import { Job51SearchEvidence } from './search-evidence.js'
import { Job51SourcingDriver, job51ReadOnlyControl, readJob51Resume } from './sourcing-driver.js'

export const job51Platform: RecruitmentPlatform = {
  listProfile: job51ListProfile,
  detailCandidateIdentity: job51DetailCandidateIdentity,
  candidateTextIdentity: job51CandidateTextIdentity,
  sourcingEntry: job51Definition.sourcingEntry,
  sourcingSearchEntry: job51Definition.sourcingSearchEntry,
  sourcingHints: JOB51_RECOMMENDATION_ROUTE,
  sourcingSearchHints: JOB51_SEARCH_ROUTE,
  readResume: readJob51Resume,
  allowsNavigation: job51ReadOnlyControl,
  observationFormat: 'dom',
  createSearchEvidence: broker => new Job51SearchEvidence(broker),
  createPositionRoute: (names, mode) => new Job51PositionRoute(names, mode === 'recommend' ? JOB51_RECOMMENDATION_ROUTE : JOB51_SEARCH_ROUTE),
  createSourcingDriver: context => new Job51SourcingDriver(context),
}
