// Every icon of the app, by what it means and not by what it looks like, so that
// a meaning has one picture everywhere. The drawings are Lucide's.
//
// They are sized in em and take the colour of the text, so an icon fits the words
// next to it with nothing said where it is used.
import {
  Activity,
  Ban,
  Box,
  Brain,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clapperboard,
  CircleDot,
  CircleStop,
  ClipboardCheck,
  Clock,
  Code,
  Coins,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  Ellipsis,
  FileText,
  FlaskConical,
  FoldVertical,
  Folder,
  FolderOpen,
  Gauge,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Globe,
  Hand,
  Image,
  Keyboard,
  LayoutGrid,
  Library,
  Lightbulb,
  List,
  Lock,
  MessageSquare,
  Mic,
  Paperclip,
  Pencil,
  TextCursorInput,
  Pin,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Save,
  ScanSearch,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  Upload,
  User,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";

const icon = (Drawing: LucideIcon, look = "") =>
  // Hidden from screen readers: the words, or the button's label, say it.
  function Icon({ className = "" }: { className?: string }) {
    return <Drawing aria-hidden size="1.25em" strokeWidth={2} className={`inline-block shrink-0 align-[-0.25em] ${look} ${className}`} />;
  };

export const AccountIcon = icon(User);
export const ApproveIcon = icon(ShieldCheck);
export const AskAiIcon = icon(Sparkles);
export const AttachIcon = icon(Paperclip);
export const AutoIcon = icon(Zap);
export const BranchIcon = icon(GitBranch);
export const BranchPrIcon = icon(GitPullRequest);
export const CameraIcon = icon(Camera);
export const CheckIcon = icon(Check);
export const CloseIcon = icon(X);
export const CommentsIcon = icon(MessageSquare);
export const CompactedIcon = icon(FoldVertical);
export const ConfirmIcon = icon(Hand);
export const ContextIcon = icon(Brain);
export const CopyIcon = icon(Copy);
export const DeleteIcon = icon(Trash2);
export const DownIcon = icon(ChevronDown);
export const DownloadIcon = icon(Download);
export const EditIcon = icon(Pencil);
export const RenameIcon = icon(TextCursorInput);
export const EditorIcon = icon(Code);
export const EffortIcon = icon(Gauge);
export const FixIcon = icon(Wrench);
export const FolderIcon = icon(Folder);
export const HaltIcon = icon(CircleStop);
export const ImageIcon = icon(Image);
export const KeyboardIcon = icon(Keyboard);
export const ListIcon = icon(List);
export const LockedIcon = icon(Lock);
export const MediaIcon = icon(Clapperboard);
export const MergeIcon = icon(GitMerge);
export const MicIcon = icon(Mic);
export const ModelIcon = icon(Cpu);
export const MoreIcon = icon(Ellipsis);
export const NewSessionIcon = icon(RotateCcw);
export const NextRoundIcon = icon(RefreshCw);
export const OpenFolderIcon = icon(FolderOpen);
export const OpenLinkIcon = icon(ExternalLink);
export const PhoneIcon = icon(Smartphone);
export const PinIcon = icon(Pin);
export const PlansIcon = icon(Library);
export const PlusIcon = icon(Plus);
export const QaIcon = icon(ClipboardCheck);
export const RecordingIcon = icon(CircleDot);
export const RefuseIcon = icon(Ban);
export const ReportIcon = icon(FileText);
export const ResetsIcon = icon(Clock);
export const RestartIcon = icon(RotateCw);
export const ReviewIcon = icon(ScanSearch);
export const RightIcon = icon(ChevronRight);
export const SaveIcon = icon(Save);
export const SearchIcon = icon(Search);
export const SendIcon = icon(Send);
export const ServerIcon = icon(Globe);
export const SettingsIcon = icon(Settings);
export const ShellModeIcon = icon(SquareTerminal);
export const SmartCommitIcon = icon(GitCommitHorizontal);
export const StartIcon = icon(Play);
export const StopIcon = icon(Square, "fill-current scale-75");
export const SystemIcon = icon(Activity);
export const TerminalIcon = icon(SquareTerminal);
export const TestsIcon = icon(FlaskConical);
export const TidyIcon = icon(LayoutGrid);
export const TipIcon = icon(Lightbulb);
export const TokensIcon = icon(Coins);
export const UnrealIcon = icon(Box);
export const UpIcon = icon(ChevronUp);
export const UploadIcon = icon(Upload);
export const WarningIcon = icon(TriangleAlert);
export const WatchIcon = icon(Eye);
