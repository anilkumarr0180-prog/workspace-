export type ProjectType = 'fixed' | 'hourly';
export type ExperienceLevel = 'entry' | 'intermediate' | 'expert';
export type ProjectDuration = 'less_than_1_month' | '1_to_3_months' | '3_to_6_months' | 'more_than_6_months';

export interface ClientInfo {
  id: string;
  name: string;
  companyName?: string;
  location: string;
  rating: number | null;
  reviewCount: number;
  totalSpent?: number;
  spendTier?: string | null;
  paymentVerified: boolean;
  memberSince: string;
  hireRate: number | null; // e.g. 85 for 85%, or null if unavailable
  openJobsCount?: number | null;
}

export interface Job {
  id: string;
  title: string;
  category: string;
  description: string;
  responsibilities?: string[];
  deliverables?: string[];
  projectType: ProjectType;
  budget: {
    type: ProjectType;
    fixedAmount?: number;
    hourlyMin?: number;
    hourlyMax?: number;
  };
  experienceLevel: ExperienceLevel;
  duration: ProjectDuration;
  skills: string[];
  client: ClientInfo;
  postedAt: string;
  proposalCount: number;
  interviewingCount?: number;
  invitesCount?: number;
  isFeatured?: boolean;
}

export interface PortfolioItem {
  id: string;
  title: string;
  description: string;
  category: string;
  imageUrl: string;
  tags: string[];
  projectUrl?: string;
}

export interface WorkExperience {
  id: string;
  title: string;
  company: string;
  period: string;
  description: string;
}

export interface EducationItem {
  id: string;
  degree: string;
  institution: string;
  year: string;
}

export interface FreelancerReview {
  id: string;
  clientName: string;
  rating: number;
  date: string;
  jobTitle: string;
  comment: string;
  amountEarned: string;
}

export interface Freelancer {
  id: string;
  username: string;
  name: string;
  avatarUrl: string;
  title: string;
  tagline: string;
  bio: string;
  hourlyRate: number;
  rating: number;
  reviewCount: number;
  jobSuccessScore: number; // e.g. 98 for 98%
  badge: 'top_rated' | 'top_rated_plus' | 'rising_talent';
  location: string;
  localTime: string;
  totalEarnings: string;
  earningsTier?: string | null;
  hoursWorked: number;
  completedJobsCount: number;
  primaryCategory: string;
  skills: string[];
  availability: 'Full-time' | 'Part-time' | 'Available now';
  englishLevel: string;
  portfolio: PortfolioItem[];
  experience: WorkExperience[];
  education: EducationItem[];
  reviews: FreelancerReview[];
}

export interface ProposalSubmission {
  id: string;
  jobId: string;
  jobTitle: string;
  bidAmount: number;
  rateType: ProjectType;
  coverLetter: string;
  deliveryDays: number;
  submittedAt: string;
  status: 'submitted' | 'under_review' | 'interviewing' | 'accepted' | 'rejected' | 'withdrawn';
}

export interface JobFilters {
  query: string;
  category: string;
  projectType: string;
  experienceLevel: string;
  minBudget?: number;
  maxBudget?: number;
  sortBy: 'newest' | 'budget_high' | 'proposals_low';
}

export interface FreelancerFilters {
  query: string;
  category: string;
  experienceLevel: string;
  minRate?: number;
  maxRate?: number;
  availability: string;
  sortBy: 'rating' | 'hourly_rate_low' | 'hourly_rate_high' | 'success_score';
}

export interface TaxonomySkill {
  id: string;
  name: string;
  slug: string;
}

export interface TaxonomyCategory {
  id: string;
  name: string;
  slug: string;
  icon?: string | null;
  skills: TaxonomySkill[];
  jobCount?: number;
}

export interface PublicFreelancer {
  id: string;
  username: string;
  fullName: string;
  avatarUrl?: string | null;
  title?: string | null;
  bio?: string | null;
  hourlyRate?: number | null;
  rating: number;
  reviewCount: number;
  totalEarnings: number;
  earningsTier?: string | null;
  skills: TaxonomySkill[];
  createdAt: string;
}

export type ContractStatus = 'pending_offer' | 'active' | 'paused' | 'completed' | 'cancelled' | 'declined';
export type TimesheetStatus = 'open' | 'submitted' | 'under_review' | 'approved' | 'disputed' | 'paid';

export interface Contract {
  id: string;
  proposalId: string;
  jobId: string;
  jobTitle: string;
  clientId: string;
  clientName?: string;
  clientAvatar?: string | null;
  companyId?: string | null;
  companyName?: string | null;
  freelancerId: string;
  freelancerName?: string;
  freelancerAvatar?: string | null;
  freelancerTitle?: string | null;
  contractType: ProjectType;
  title: string;
  hourlyRate?: number | null;
  fixedPrice?: number | null;
  weeklyHourLimit?: number | null;
  allowManualTime: boolean;
  status: ContractStatus;
  offerMessage?: string | null;
  offerExpiresAt?: string | null;
  offerAcceptedAt?: string | null;
  offerDeclinedAt?: string | null;
  declinedReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveTimerSession {
  id: string;
  contractId: string;
  freelancerId: string;
  startTime: string;
  memo: string;
  createdAt: string;
}

export interface TimeEntry {
  id: string;
  contractId: string;
  contractTitle?: string;
  timesheetId?: string | null;
  freelancerId: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  memo: string;
  source: 'timer' | 'manual';
  createdAt: string;
}

export interface WorkDiarySlot {
  id: string;
  contractId: string;
  timeEntryId?: string | null;
  freelancerId: string;
  slotTime: string;
  durationMinutes: number;
  activityScore: number;
  keystrokesCount: number;
  mouseClicksCount: number;
  memo: string;
  screenshotUrl?: string | null;
  isManual: boolean;
  createdAt: string;
}

export interface Timesheet {
  id: string;
  contractId: string;
  clientId: string;
  freelancerId: string;
  weekStartDate: string;
  totalMinutes: number;
  totalAmount: number;
  status: TimesheetStatus;
  createdAt: string;
  updatedAt: string;
}

export type MilestoneStatus =
  | 'planned'
  | 'funded'
  | 'in_progress'
  | 'submitted'
  | 'revision_requested'
  | 'approved'
  | 'released'
  | 'cancelled';

export type DeliveryReviewStatus = 'pending' | 'approved' | 'revision_requested' | 'superseded';

export type LedgerEventType =
  | 'escrow_funded'
  | 'escrow_released'
  | 'payout_disbursed'
  | 'service_fee_deducted'
  | 'escrow_refund'
  | 'hourly_funded'
  | 'hourly_billed';

export type LedgerStatus = 'succeeded' | 'pending' | 'reversed';

export interface DeliveryAttachment {
  title: string;
  url: string;
  type?: string;
}

export interface MilestoneDelivery {
  id: string;
  milestoneId: string;
  freelancerId: string;
  freelancerName?: string;
  freelancerAvatar?: string | null;
  deliveryNotes: string;
  attachments: DeliveryAttachment[];
  submittedAt: string;
  reviewStatus: DeliveryReviewStatus;
  clientFeedback?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  version: number;
  createdAt: string;
}

export interface ContractMilestone {
  id: string;
  contractId: string;
  clientId: string;
  clientName?: string;
  freelancerId: string;
  freelancerName?: string;
  title: string;
  description: string;
  amount: number;
  currency: string;
  sequenceOrder: number;
  dueDate?: string | null;
  status: MilestoneStatus;
  createdAt: string;
  updatedAt: string;
  deliveries?: MilestoneDelivery[];
}

export interface PaymentLedgerEntry {
  id: string;
  contractId: string;
  milestoneId?: string | null;
  milestoneTitle?: string | null;
  fromUserId?: string | null;
  fromUserName?: string | null;
  toUserId?: string | null;
  toUserName?: string | null;
  amount: number;
  currency: string;
  eventType: LedgerEventType;
  status: LedgerStatus;
  description: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export type NotificationType =
  | 'job_created'
  | 'proposal_received'
  | 'proposal_submitted'
  | 'proposal_declined'
  | 'proposal_status_updated'
  | 'contract_offer_received'
  | 'contract_offer_accepted'
  | 'contract_offer_declined'
  | 'contract_feedback_revealed'
  | 'contract_ended_feedback_required'
  | 'milestone_funded'
  | 'milestone_work_submitted'
  | 'milestone_revision_requested'
  | 'milestone_approved'
  | 'contract_created'
  | 'payment_processed'
  | 'system_announcement'
  | 'new_message';

export interface NotificationItem {
  id: string;
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  link?: string | null;
  read: boolean;
  readAt?: string | null;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export type MessageType = 'text' | 'image' | 'file' | 'system';

export interface Message {
  id: string;
  conversationId: string;
  senderId: string;
  senderName?: string;
  senderAvatar?: string | null;
  content: string;
  messageType: MessageType;
  attachmentPath?: string | null;
  attachmentName?: string | null;
  attachmentSize?: number | null;
  attachmentType?: string | null;
  attachmentUrl?: string | null;
  createdAt: string;
  updatedAt: string;
  editedAt?: string | null;
  deletedAt?: string | null;
}

export interface ConversationParticipant {
  id: string;
  conversationId: string;
  userId: string;
  fullName: string;
  avatarUrl?: string | null;
  username: string;
  title?: string | null;
  activeMode?: 'client' | 'freelancer';
  lastReadAt: string;
  joinedAt: string;
}

export interface Conversation {
  id: string;
  createdBy: string;
  jobId?: string | null;
  jobTitle?: string | null;
  proposalId?: string | null;
  contractId?: string | null;
  contractTitle?: string | null;
  contractStatus?: ContractStatus | null;
  contractType?: ProjectType | null;
  hourlyRate?: number | null;
  fixedPrice?: number | null;
  weeklyHourLimit?: number | null;
  title?: string | null;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
  participants: ConversationParticipant[];
  otherParticipant?: ConversationParticipant;
  lastMessage?: Message | null;
  unreadCount: number;
  myLastReadAt: string;
}

export interface TypingPayload {
  userId: string;
  userName: string;
  isTyping: boolean;
}

export interface UserPresence {
  userId: string;
  userName: string;
  onlineAt: string;
}

export interface ReviewDimensionScores {
  skills?: number;
  quality?: number;
  communication?: number;
  deadlines?: number;
  cooperation?: number;
  availability?: number;
}

export interface ContractReviewRecord {
  id: string;
  contractId: string;
  reviewerId: string;
  revieweeId: string;
  reviewerRole: 'client' | 'freelancer';
  rating: number;
  scores: ReviewDimensionScores;
  feedbackText: string;
  privateNps?: number | null;
  privateFeedback?: string | null;
  endReason: string;
  isPublic: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ContractReviewDisplay {
  id?: string;
  rating?: number;
  scores?: ReviewDimensionScores;
  feedbackText?: string;
  endReason?: string;
  isPublic: boolean;
  isSubmitted?: boolean;
  createdAt?: string;
  reviewerName?: string;
  reviewerAvatar?: string | null;
}

export interface ContractReviewsStatusResult {
  success: boolean;
  error?: string;
  contractStatus?: string;
  bothSubmitted?: boolean;
  myReview?: ContractReviewDisplay | null;
  otherReview?: ContractReviewDisplay | null;
}

export interface EndContractInput {
  contractId: string;
  endReason: string;
  rating: number;
  feedbackText: string;
  scores?: ReviewDimensionScores;
  privateNps?: number | null;
  privateFeedback?: string | null;
}




