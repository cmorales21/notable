'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { useParams, useRouter } from 'next/navigation'
import Image from 'next/image'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { toggleEngagement } from '@/lib/engagement'
import { checkedWrite } from '@/lib/writes'
import { RecModal, Recommendation, RecComment, RecProfile, sortComments } from '@/app/components/CategoryFeed'
import EmptyState from '@/app/components/EmptyState'
import { ReportModal } from '@/app/components/feed/ReportModal'
import { ProfileSkeleton, ProfileGridSkeleton } from '@/app/components/skeletons'
import { useToast } from '@/app/components/Toast'
import {
  type FullProfile, type Collection, type CollectionCategory,
  CATEGORY_COLORS, CATEGORY_LABELS, COLLECTION_CATEGORIES,
} from '@/app/components/profile/types'
import { CATEGORY_ORDER, theme, type Category } from '@/app/lib/theme'
import { Avatar } from '@/app/components/Avatar'
import { GridTile } from '@/app/components/profile/GridTile'
import { AddToCollectionMenu } from '@/app/components/profile/AddToCollectionMenu'
import { FollowListModal } from '@/app/components/profile/FollowListModal'
import { CollectionCard } from '@/app/components/profile/CollectionCard'
import { NewCollectionModal } from '@/app/components/profile/NewCollectionModal'
import { EditProfileModal } from '@/app/components/profile/EditProfileModal'

// ─── Page-only types & constants ──────────────────────────────────────────────

interface SavedCollection {
  id: string
  name: string
  category: string
  item_count: number
  owner_name: string | null
  owner_handle: string | null
}

type TabId = 'posted' | 'liked' | 'bookmarked' | 'collections'
type CategoryFilter = 'all' | Category

const CATEGORIES: CategoryFilter[] = ['all', ...CATEGORY_ORDER]

const TAB_LABELS: Record<TabId, string> = {
  posted: 'Posted',
  liked: 'Liked',
  bookmarked: 'Bookmarked',
  collections: 'Collections',
}

const PROFILE_PAGE_SIZE = 60
const REC_COLUMNS = 'id, user_id, category, title, description, image_url, external_url, item_id, created_at'


// ─── Main page ────────────────────────────────────────────────────────────────

export default function ProfilePage() {
  const { handle } = useParams<{ handle: string }>()
  const router = useRouter()
  const supabase = useRef(createClient())

  const [profile, setProfile] = useState<FullProfile | null>(null)
  const [notFound, setNotFound] = useState(false)

  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [currentUserProfile, setCurrentUserProfile] = useState<RecProfile | null>(null)
  const [isOwnProfile, setIsOwnProfile] = useState(false)

  const [profileLoading, setProfileLoading] = useState(true)
  const [isFollowing, setIsFollowing] = useState(false)
  const [isPendingFollow, setIsPendingFollow] = useState(false)
  const [followerCount, setFollowerCount] = useState(0)
  const [followingCount, setFollowingCount] = useState(0)
  const [followLoading, setFollowLoading] = useState(false)
  const [followHovered, setFollowHovered] = useState(false)

  const [iBlockedThem, setIBlockedThem] = useState(false)
  const [theyBlockedMe, setTheyBlockedMe] = useState(false)
  const [blockMenuOpen, setBlockMenuOpen] = useState(false)
  const [blockConfirm, setBlockConfirm] = useState(false)
  const [blockLoading, setBlockLoading] = useState(false)
  const toast = useToast()
  const [reportOpen, setReportOpen] = useState(false)

  // Followers/following modal
  const [followListModal, setFollowListModal] = useState<'followers' | 'following' | null>(null)

  const [activeTab, setActiveTab] = useState<TabId>('posted')
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')

  const [recs, setRecs] = useState<Recommendation[]>([])
  const [recsLoading, setRecsLoading] = useState(true)
  const [recsError, setRecsError] = useState(false)
  const [recsHasMore, setRecsHasMore] = useState(false)
  const [recsLoadingMore, setRecsLoadingMore] = useState(false)
  // Rows consumed from the source table (recommendations / likes / bookmarks) —
  // not recs.length, since liked/bookmarked ids can point at deleted recs.
  const recsOffsetRef = useRef(0)

  const avatarInputRef = useRef<HTMLInputElement>(null)
  const [avatarUploading, setAvatarUploading] = useState(false)
  const [avatarHovered, setAvatarHovered] = useState(false)

  const [editOpen, setEditOpen] = useState(false)

  const [collections, setCollections] = useState<Collection[]>([])
  const [collectionsLoading, setCollectionsLoading] = useState(false)
  const [collectionsError, setCollectionsError] = useState(false)
  const [newCollectionOpen, setNewCollectionOpen] = useState(false)

  const [userCollections, setUserCollections] = useState<Collection[]>([])
  const [collectionMembership, setCollectionMembership] = useState<Map<string, Set<string>>>(new Map())
  const [menuRec, setMenuRec] = useState<Recommendation | null>(null)
  const [menuPosition, setMenuPosition] = useState<{ top: number; right: number } | null>(null)
  const [menuNewCollectionOpen, setMenuNewCollectionOpen] = useState(false)

  const [collectionsFilter, setCollectionsFilter] = useState<CollectionCategory | 'all'>('all')

  const [savedCollections, setSavedCollections] = useState<SavedCollection[]>([])
  const [savedCollectionsLoaded, setSavedCollectionsLoaded] = useState(false)

  const [selectedRec, setSelectedRec] = useState<Recommendation | null>(null)
  const [modalComments, setModalComments] = useState<RecComment[]>([])
  const [modalLoadingComments, setModalLoadingComments] = useState(false)
  const [modalCommentInput, setModalCommentInput] = useState('')
  const [modalSubmittingComment, setModalSubmittingComment] = useState(false)
  const [modalLiked, setModalLiked] = useState(false)
  const [modalBookmarked, setModalBookmarked] = useState(false)
  const [modalLikeCount, setModalLikeCount] = useState(0)
  const [modalCommentCount, setModalCommentCount] = useState(0)
  const commentInputRef = useRef<HTMLTextAreaElement>(null)

  // ── Load profile & current user ─────────────────────────────────────────────

  useEffect(() => {
    async function loadProfile() {
      try {
        const [{ data: profileData }, { data: { user } }] = await Promise.all([
          supabase.current.from('profiles')
            .select('id, name, handle, bio, avatar_url, profile_private, collections_private')
            .eq('handle', handle).maybeSingle(),
          supabase.current.auth.getUser(),
        ])

        if (!profileData) { setNotFound(true); return }

        const uid = user?.id ?? null
        setCurrentUserId(uid)
        const isOwn = uid === profileData.id
        setIsOwnProfile(isOwn)
        const isOther = !!uid && !isOwn

        // Resolve the block state before setting any identifying header
        // data. If the profile owner has blocked this viewer, the header
        // (name/avatar/bio/counts) must never render — even briefly — so
        // we short-circuit here and let the render show the private gate.
        if (isOther) {
          const [{ data: iBlockRow }, { data: theyBlockRow }] = await Promise.all([
            supabase.current.from('user_blocks').select('id').eq('blocker_id', uid).eq('blocked_id', profileData.id).maybeSingle(),
            supabase.current.from('user_blocks').select('id').eq('blocker_id', profileData.id).eq('blocked_id', uid).maybeSingle(),
          ])
          setIBlockedThem(!!iBlockRow)
          setTheyBlockedMe(!!theyBlockRow)
          if (theyBlockRow) return
        }

        setProfile(profileData as FullProfile)

        if (uid) {
          const [{ data: myProfile }, { data: followRow }, { count: followerCnt }, { count: followingCnt }] = await Promise.all([
            supabase.current.from('profiles').select('name, handle, avatar_url').eq('id', uid).maybeSingle(),
            supabase.current.from('follows').select('id, status').eq('follower_id', uid).eq('following_id', profileData.id).maybeSingle(),
            supabase.current.from('follows').select('*', { count: 'exact', head: true }).eq('following_id', profileData.id).eq('status', 'accepted'),
            supabase.current.from('follows').select('*', { count: 'exact', head: true }).eq('follower_id', profileData.id).eq('status', 'accepted'),
          ])
          setCurrentUserProfile(myProfile as RecProfile)
          const fr = followRow as { id: string; status: string } | null
          setIsFollowing(fr?.status === 'accepted')
          setIsPendingFollow(fr?.status === 'pending')
          setFollowerCount(followerCnt ?? 0)
          setFollowingCount(followingCnt ?? 0)
        } else {
          const [{ count: followerCnt }, { count: followingCnt }] = await Promise.all([
            supabase.current.from('follows').select('*', { count: 'exact', head: true }).eq('following_id', profileData.id).eq('status', 'accepted'),
            supabase.current.from('follows').select('*', { count: 'exact', head: true }).eq('follower_id', profileData.id).eq('status', 'accepted'),
          ])
          setFollowerCount(followerCnt ?? 0)
          setFollowingCount(followingCnt ?? 0)
        }
      } finally {
        setProfileLoading(false)
      }
    }
    loadProfile()
  }, [handle])

  // ── Load recs for active tab ────────────────────────────────────────────────

  const fetchRecsPage = useCallback(async (tab: TabId, profileId: string, offset: number) => {
    const to = offset + PROFILE_PAGE_SIZE - 1
    let rows: Recommendation[] = []
    let consumed = 0
    let failed = false

    if (tab === 'posted') {
      const { data, error } = await supabase.current
        .from('recommendations').select(REC_COLUMNS)
        .eq('user_id', profileId).order('created_at', { ascending: false })
        .range(offset, to)
      if (error) failed = true
      rows = (data ?? []) as unknown as Recommendation[]
      consumed = rows.length
    } else if (tab === 'liked' || tab === 'bookmarked') {
      const { data: idData, error: idErr } = await supabase.current
        .from(tab === 'liked' ? 'likes' : 'bookmarks')
        .select('recommendation_id').eq('user_id', profileId)
        .order('created_at', { ascending: false })
        .range(offset, to)
      if (idErr) failed = true
      const ids = (idData ?? []).map((r: { recommendation_id: string }) => r.recommendation_id)
      consumed = ids.length
      if (ids.length > 0) {
        const { data, error } = await supabase.current
          .from('recommendations').select(REC_COLUMNS)
          .in('id', ids).order('created_at', { ascending: false })
        if (error) failed = true
        rows = (data ?? []) as unknown as Recommendation[]
      }
    }

    if (!failed && rows.length > 0) {
      const userIds = [...new Set(rows.map(r => r.user_id))]
      const { data: profilesData } = await supabase.current
        .from('profiles').select('id, name, handle, avatar_url').in('id', userIds)
      const profileMap: Record<string, RecProfile> = {}
      for (const p of profilesData ?? []) profileMap[p.id] = p
      rows = rows.map(r => ({ ...r, profiles: profileMap[r.user_id] ?? null }))
    }

    return { rows, consumed, failed }
  }, [])

  const loadRecs = useCallback(async (tab: TabId, profileId: string) => {
    setRecsLoading(true)
    setRecs([])
    setRecsError(false)
    setRecsHasMore(false)
    recsOffsetRef.current = 0
    try {
      const { rows, consumed, failed } = await fetchRecsPage(tab, profileId, 0)
      if (failed) {
        setRecsError(true)
        setRecs([])
        return
      }
      recsOffsetRef.current = consumed
      setRecsHasMore(consumed === PROFILE_PAGE_SIZE)
      setRecs(rows)
    } finally {
      setRecsLoading(false)
    }
  }, [fetchRecsPage])

  const loadMoreRecs = useCallback(async () => {
    if (!recsHasMore || recsLoadingMore || !profile) return
    setRecsLoadingMore(true)
    try {
      const { rows, consumed, failed } = await fetchRecsPage(activeTab, profile.id, recsOffsetRef.current)
      if (failed) {
        setRecsHasMore(false)
        return
      }
      recsOffsetRef.current += consumed
      setRecsHasMore(consumed === PROFILE_PAGE_SIZE)
      if (rows.length > 0) setRecs(prev => [...prev, ...rows])
    } finally {
      setRecsLoadingMore(false)
    }
  }, [recsHasMore, recsLoadingMore, profile, activeTab, fetchRecsPage])

  // Stable ref so the IntersectionObserver callback always calls the latest loadMoreRecs
  const recsSentinelRef = useRef<HTMLDivElement>(null)
  const loadMoreRecsRef = useRef(loadMoreRecs)
  useEffect(() => { loadMoreRecsRef.current = loadMoreRecs }, [loadMoreRecs])

  useEffect(() => {
    const sentinel = recsSentinelRef.current
    if (!sentinel || !recsHasMore || recsLoading) return
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) loadMoreRecsRef.current() },
      { rootMargin: '500px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [recsHasMore, recsLoading])

  useEffect(() => {
    if (!profile) return
    if (activeTab === 'collections') return
    const gated = (profile.profile_private === true && !isOwnProfile && !isFollowing) || iBlockedThem || theyBlockedMe
    if (gated) { setRecs([]); setRecsHasMore(false); setRecsLoading(false); return }
    // Bookmarks are always private — only the owner can ever see them.
    if (activeTab === 'bookmarked' && !isOwnProfile) {
      setActiveTab('posted')
      return
    }
    loadRecs(activeTab, profile.id)
    setCategoryFilter('all')
  }, [activeTab, profile, isOwnProfile, isFollowing, iBlockedThem, theyBlockedMe, loadRecs])

  const loadCollections = useCallback(async (profileId: string) => {
    setCollectionsLoading(true)
    setCollections([])
    setCollectionsError(false)
    try {
      const { data, error } = await supabase.current
        .from('collections')
        .select('*, collection_items(recommendation_id, recommendations(image_url))')
        .eq('user_id', profileId)
        .order('position', { ascending: true })
        .order('created_at', { ascending: false })
      if (error) {
        if (process.env.NODE_ENV !== 'production') console.error('[Notable] collections load failed:', error.message)
        setCollectionsError(true)
        return
      }
      setCollections((data ?? []) as unknown as Collection[])
    } finally {
      setCollectionsLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!profile || activeTab !== 'collections') return
    const gated = (profile.profile_private === true && !isOwnProfile && !isFollowing && !iBlockedThem) || (theyBlockedMe && !isOwnProfile)
    if (gated) { setCollections([]); setCollectionsLoading(false); return }
    loadCollections(profile.id)
  }, [activeTab, profile, isOwnProfile, isFollowing, iBlockedThem, theyBlockedMe, loadCollections])

  // ── Load own collections for add-to-collection menu ─────────────────────────

  useEffect(() => {
    if (!isOwnProfile || !currentUserId) return
    async function loadOwnerCollections() {
      const { data } = await supabase.current
        .from('collections')
        .select('*, collection_items(recommendation_id, recommendations(image_url))')
        .eq('user_id', currentUserId!)
        .order('position', { ascending: true })
        .order('created_at', { ascending: false })
      setUserCollections((data ?? []) as unknown as Collection[])
    }
    loadOwnerCollections()
  }, [isOwnProfile, currentUserId])

  // ── Load rec-to-collection membership for visible grid items ─────────────────

  useEffect(() => {
    if (!isOwnProfile || recs.length === 0 || userCollections.length === 0) return
    const collectionIds = userCollections.map(c => c.id)
    const recIds = recs.map(r => r.id)
    async function loadMembership() {
      const { data } = await supabase.current
        .from('collection_items')
        .select('collection_id, recommendation_id')
        .in('collection_id', collectionIds)
        .in('recommendation_id', recIds)
      const map = new Map<string, Set<string>>()
      for (const row of (data ?? []) as { collection_id: string; recommendation_id: string }[]) {
        const s = map.get(row.recommendation_id) ?? new Set<string>()
        s.add(row.collection_id)
        map.set(row.recommendation_id, s)
      }
      setCollectionMembership(map)
    }
    loadMembership()
  }, [isOwnProfile, recs, userCollections])

  // ── Load bookmarked collections (saved from others) ─────────────────────────

  useEffect(() => {
    if (!isOwnProfile || activeTab !== 'collections' || !currentUserId || savedCollectionsLoaded) return
    async function loadSavedCollections() {
      const { data: bmData } = await supabase.current
        .from('collection_bookmarks').select('collection_id').eq('user_id', currentUserId!)
      const ids = (bmData ?? []).map((b: { collection_id: string }) => b.collection_id)
      if (ids.length === 0) { setSavedCollectionsLoaded(true); return }

      const { data: colData } = await supabase.current
        .from('collections')
        .select('id, name, category, is_private, user_id, collection_items(count)')
        .in('id', ids)
        .eq('is_private', false)
        .neq('user_id', currentUserId!)

      if (!colData || colData.length === 0) { setSavedCollectionsLoaded(true); return }

      const ownerIds = [...new Set(colData.map((c: { user_id: string }) => c.user_id))]
      const { data: ownersData } = await supabase.current
        .from('profiles').select('id, name, handle').in('id', ownerIds)

      const ownerMap: Record<string, { name: string | null; handle: string | null }> = {}
      for (const o of (ownersData ?? []) as { id: string; name: string | null; handle: string | null }[]) {
        ownerMap[o.id] = o
      }

      setSavedCollections(colData.map((c: { id: string; name: string; category: string; user_id: string; collection_items: { count: number }[] }) => ({
        id: c.id,
        name: c.name,
        category: c.category,
        item_count: c.collection_items?.[0]?.count ?? 0,
        owner_name: ownerMap[c.user_id]?.name ?? null,
        owner_handle: ownerMap[c.user_id]?.handle ?? null,
      })))
      setSavedCollectionsLoaded(true)
    }
    loadSavedCollections()
  }, [isOwnProfile, activeTab, currentUserId, savedCollectionsLoaded])

  // ── Open rec menu ───────────────────────────────────────────────────────────

  function openRecMenu(rec: Recommendation, buttonRect: DOMRect) {
    setMenuRec(rec)
    const right = Math.max(8, window.innerWidth - buttonRect.right - 4)
    const top = Math.min(buttonRect.bottom + 6, window.innerHeight - 320)
    setMenuPosition({ top, right })
  }

  // ── Toggle collection membership ────────────────────────────────────────────

  async function handleToggleCollection(recId: string, collectionId: string) {
    const currentSet = collectionMembership.get(recId) ?? new Set<string>()
    const isIn = currentSet.has(collectionId)

    // Optimistic update
    const nextSet = new Set(currentSet)
    if (isIn) { nextSet.delete(collectionId) } else { nextSet.add(collectionId) }
    setCollectionMembership(prev => { const n = new Map(prev); n.set(recId, nextSet); return n })

    if (isIn) {
      const { error } = await supabase.current
        .from('collection_items').delete()
        .eq('collection_id', collectionId).eq('recommendation_id', recId)
      if (error) setCollectionMembership(prev => { const n = new Map(prev); n.set(recId, currentSet); return n })
    } else {
      const { error } = await supabase.current
        .from('collection_items').insert({ collection_id: collectionId, recommendation_id: recId })
      if (error) {
        setCollectionMembership(prev => { const n = new Map(prev); n.set(recId, currentSet); return n })
        return
      }
      // Auto-set cover if collection has none
      const col = userCollections.find(c => c.id === collectionId)
      if (col && !col.cover_recommendation_id) {
        await supabase.current.from('collections').update({
          cover_recommendation_id: recId, updated_at: new Date().toISOString(),
        }).eq('id', collectionId)
        setUserCollections(prev => prev.map(c =>
          c.id === collectionId ? { ...c, cover_recommendation_id: recId } : c
        ))
      }
      setUserCollections(prev => prev.map(c =>
        c.id === collectionId
          ? { ...c, collection_items: [...(c.collection_items ?? []), { recommendation_id: recId, recommendations: null }] }
          : c
      ))
    }
  }

  // ── Follow / Unfollow ───────────────────────────────────────────────────────

  async function handleFollow() {
    if (!currentUserId || !profile || followLoading) return
    setFollowLoading(true)
    if (isFollowing) {
      const ok = await checkedWrite(
        supabase.current.from('follows').delete().eq('follower_id', currentUserId).eq('following_id', profile.id)
      )
      if (ok) {
        setIsFollowing(false)
        setFollowerCount(c => c - 1)
        toast('Unfollowed')
      } else {
        toast('Couldn’t unfollow. Please try again.')
      }
    } else if (isPendingFollow) {
      const ok = await checkedWrite(
        supabase.current.from('follows').delete().eq('follower_id', currentUserId).eq('following_id', profile.id)
      )
      if (ok) {
        await checkedWrite(
          supabase.current.from('notifications').delete()
            .eq('user_id', profile.id).eq('actor_id', currentUserId).eq('type', 'follow_request')
        )
        setIsPendingFollow(false)
        toast('Follow request canceled')
      } else {
        toast('Couldn’t cancel the request. Please try again.')
      }
    } else if (profile.profile_private) {
      const ok = await checkedWrite(
        supabase.current.from('follows').insert({ follower_id: currentUserId, following_id: profile.id, status: 'pending' })
      )
      if (ok) {
        setIsPendingFollow(true)
        toast('Follow request sent')
      } else {
        toast('Couldn’t send the request. Please try again.')
      }
    } else {
      const ok = await checkedWrite(
        supabase.current.from('follows').insert({ follower_id: currentUserId, following_id: profile.id })
      )
      if (ok) {
        setIsFollowing(true)
        setFollowerCount(c => c + 1)
        toast(`Following ${profile.name ?? profile.handle ?? 'them'}`)
      } else {
        toast('Couldn’t follow. Please try again.')
      }
    }
    setFollowLoading(false)
  }

  // ── Block / Unblock ─────────────────────────────────────────────────────────

  async function handleBlock() {
    if (!currentUserId || !profile || blockLoading) return
    setBlockLoading(true)
    const name = profile.name ?? `@${profile.handle}`
    const { error } = await supabase.current.from('user_blocks').insert({ blocker_id: currentUserId, blocked_id: profile.id })
    if (error) {
      toast(`Couldn’t block ${name}. Please try again.`)
      setBlockLoading(false)
      return
    }
    await Promise.all([
      supabase.current.from('follows').delete().eq('follower_id', currentUserId).eq('following_id', profile.id),
      supabase.current.from('follows').delete().eq('follower_id', profile.id).eq('following_id', currentUserId),
    ])
    if (isFollowing) {
      setIsFollowing(false)
      setFollowerCount(c => c - 1)
    }
    setIBlockedThem(true)
    setBlockConfirm(false)
    setBlockMenuOpen(false)
    toast(`${name} blocked`)
    setBlockLoading(false)
  }

  async function handleUnblock() {
    if (!currentUserId || !profile) return
    const name = profile.name ?? `@${profile.handle}`
    const { error } = await supabase.current.from('user_blocks').delete()
      .eq('blocker_id', currentUserId).eq('blocked_id', profile.id)
    if (error) {
      toast(`Couldn’t unblock ${name}. Please try again.`)
      return
    }
    setIBlockedThem(false)
    setBlockMenuOpen(false)
    toast(`${name} unblocked`)
  }

  // ── Avatar upload ───────────────────────────────────────────────────────────

  async function handleAvatarUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file || !currentUserId) return
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
    if (!allowedTypes.includes(file.type)) return
    if (file.size > 5 * 1024 * 1024) return
    setAvatarUploading(true)
    try {
      const mimeToExt: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }
      const ext = mimeToExt[file.type] ?? 'jpg'
      const path = `${currentUserId}/avatar.${ext}`
      const { error: upErr } = await supabase.current.storage.from('avatars').upload(path, file, { upsert: true, contentType: file.type })
      if (upErr) throw upErr
      const { data: { publicUrl } } = supabase.current.storage.from('avatars').getPublicUrl(path)
      const { error: updErr } = await supabase.current.from('profiles').update({ avatar_url: publicUrl }).eq('id', currentUserId)
      if (updErr) throw updErr
      setProfile(prev => prev ? { ...prev, avatar_url: publicUrl } : prev)
      window.dispatchEvent(new CustomEvent('notable:avatar-updated', { detail: { url: publicUrl } }))
      toast('Photo updated')
    } catch (err) {
      if (process.env.NODE_ENV !== 'production') console.error('Avatar upload failed:', err)
      toast('Couldn’t update your photo. Please try again.')
    } finally {
      setAvatarUploading(false)
    }
  }

  // ── Open rec modal ──────────────────────────────────────────────────────────

  async function openRecModal(rec: Recommendation) {
    setSelectedRec(rec)
    setModalCommentInput('')
    setModalLoadingComments(true)

    const [commentsResRaw, likesRes, myLikeRes, myBmRes] = await Promise.all([
      supabase.current.from('comments').select('*, profiles(name, handle, avatar_url), comment_likes(id, user_id)')
        .eq('recommendation_id', rec.id).order('created_at', { ascending: true }),
      supabase.current.from('likes').select('id').eq('recommendation_id', rec.id),
      currentUserId
        ? supabase.current.from('likes').select('id').eq('user_id', currentUserId).eq('recommendation_id', rec.id).maybeSingle()
        : Promise.resolve({ data: null }),
      currentUserId
        ? supabase.current.from('bookmarks').select('id').eq('user_id', currentUserId).eq('recommendation_id', rec.id).maybeSingle()
        : Promise.resolve({ data: null }),
    ])

    // Fallback if comment_likes table doesn't exist yet
    let commentsData = commentsResRaw.data
    if (commentsResRaw.error) {
      const { data: fallback } = await supabase.current
        .from('comments').select('*, profiles(name, handle, avatar_url)')
        .eq('recommendation_id', rec.id).order('created_at', { ascending: true })
      commentsData = fallback
    }
    const sortedComments = sortComments(commentsData ?? [])
    setModalComments(sortedComments)
    setModalLikeCount(likesRes.data?.length ?? 0)
    setModalLiked(!!myLikeRes.data)
    setModalBookmarked(!!myBmRes.data)
    setModalCommentCount(sortedComments.length)
    setModalLoadingComments(false)
  }

  async function handleModalLike(e: React.MouseEvent) {
    e.stopPropagation()
    if (!currentUserId || !selectedRec) return
    await toggleEngagement(supabase.current, {
      kind: 'like',
      scope: 'rec',
      targetId: selectedRec.id,
      userId: currentUserId,
      isActive: modalLiked,
      apply: (active) => {
        setModalLiked(active)
        setModalLikeCount(c => c + (active ? 1 : -1))
      },
      toast,
    })
  }

  async function handleModalBookmark(e: React.MouseEvent) {
    e.stopPropagation()
    if (!currentUserId || !selectedRec) return
    await toggleEngagement(supabase.current, {
      kind: 'bookmark',
      scope: 'rec',
      targetId: selectedRec.id,
      userId: currentUserId,
      isActive: modalBookmarked,
      apply: (active) => {
        setModalBookmarked(active)
      },
      toast,
    })
  }

  async function handleModalComment(e: React.FormEvent) {
    e.preventDefault()
    if (!currentUserId || !selectedRec || !modalCommentInput.trim()) return
    setModalSubmittingComment(true)
    const text = modalCommentInput.trim()
    setModalCommentInput('')
    const { data: inserted, error } = await supabase.current
      .from('comments')
      .insert({ user_id: currentUserId, recommendation_id: selectedRec.id, text })
      .select('*')
      .single()
    if (error && process.env.NODE_ENV !== 'production') console.error('[Notable] comment insert error:', error.message)
    if (!error && inserted) {
      const newComment: RecComment = { ...inserted, profiles: currentUserProfile, comment_likes: [] }
      setModalComments(prev => sortComments([...prev, newComment]))
      setModalCommentCount(c => c + 1)
    }
    setModalSubmittingComment(false)
  }

  // ── Scroll lock ─────────────────────────────────────────────────────────────

  useEffect(() => {
    document.body.style.overflow = (selectedRec || followListModal || blockConfirm || newCollectionOpen) ? 'hidden' : ''
    return () => { document.body.style.overflow = '' }
  }, [selectedRec, followListModal, blockConfirm, newCollectionOpen])

  // ── Derived values ──────────────────────────────────────────────────────────

  const filteredRecs = categoryFilter === 'all' ? recs : recs.filter(r => r.category === categoryFilter)
  const accentColor = selectedRec ? (CATEGORY_COLORS[selectedRec.category] ?? '#6b5d4f') : '#6b5d4f'
  // Posted + Liked are always public. Bookmarked is always private — owner only.
  const showCollections = isOwnProfile || !profile?.collections_private || isFollowing
  const tabs: TabId[] = [
    'posted',
    'liked',
    ...(isOwnProfile ? ['bookmarked' as TabId] : []),
    ...(showCollections ? ['collections' as TabId] : []),
  ]
  const isPrivateAndGated = (profile?.profile_private === true && !isOwnProfile && !isFollowing && !iBlockedThem) || (theyBlockedMe && !isOwnProfile)
  const privateGateMessage = isPendingFollow
    ? `Your follow request is pending. ${profile?.name ?? `@${profile?.handle}`} needs to approve it.`
    : `Follow ${profile?.name ?? `@${profile?.handle}`} to see their recommendations.`

  // ── Early returns ───────────────────────────────────────────────────────────

  if (notFound) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '60vh', gap: '12px' }}>
        <p className="font-display" style={{ fontSize: '1.4rem', fontWeight: 600, color: '#33261a' }}>Profile not found</p>
        <p className="font-body" style={{ color: '#6b5d4f', fontSize: '14px' }}>@{handle} doesn&apos;t exist.</p>
      </div>
    )
  }

  if (profileLoading) {
    return <ProfileSkeleton />
  }

  // Viewer has been blocked by the profile owner: `profile` was
  // intentionally never set upstream to keep the header from rendering.
  // Show the standard "private" gate — deliberately not "blocked", so the
  // owner's choice isn't disclosed to the viewer.
  if (theyBlockedMe) {
    return (
      <div style={{ maxWidth: '680px', margin: '0 auto', padding: '14px 20px 48px' }}>
        <div style={{
          display: 'flex', flexDirection: 'column', alignItems: 'center',
          paddingTop: '96px', gap: '10px', textAlign: 'center',
        }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="#6b5d4f" strokeWidth="1.5"
            strokeLinecap="round" strokeLinejoin="round" width="36" height="36">
            <rect x="3" y="11" width="18" height="11" rx="2" />
            <path d="M7 11V7a5 5 0 0110 0v4" />
          </svg>
          <p className="font-display" style={{ fontSize: '1.15rem', fontWeight: 600, color: '#33261a', marginTop: '6px' }}>
            This profile is private
          </p>
          <p className="font-body" style={{ color: '#6b5d4f', fontSize: '14px', maxWidth: '260px', lineHeight: '1.55' }}>
            Follow @{handle} to see their recommendations.
          </p>
        </div>
      </div>
    )
  }

  if (!profile) {
    return <ProfileSkeleton />
  }

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <>
      <style>{`
        @keyframes spin { to { transform: rotate(360deg) } }
        @keyframes fadeIn { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: translateY(0) } }
        .grid-tile-anim { animation: fadeIn 0.3s ease both; }
        .count-btn { cursor: pointer; background: none; border: none; padding: 0; color: #6b5d4f; font-family: var(--font-body, 'DM Sans', sans-serif); font-size: 13px; }
        .count-btn:hover { color: #a09278; text-decoration: underline; text-underline-offset: 2px; }
      `}</style>

      <div style={{ maxWidth: '680px', margin: '0 auto', padding: '14px 20px 48px' }}>

        {/* ── Profile header ─────────────────────────────────────────── */}
        <div style={{ display: 'flex', gap: '16px', alignItems: 'flex-start', marginBottom: '14px' }}>

          {/* Avatar */}
          <div style={{ flexShrink: 0, position: 'relative' }}>
            {isOwnProfile ? (
              <button
                onClick={() => avatarInputRef.current?.click()}
                onMouseEnter={() => setAvatarHovered(true)}
                onMouseLeave={() => setAvatarHovered(false)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, position: 'relative', display: 'block' }}
                title="Change profile photo"
              >
                {profile.avatar_url ? (
                  <Image
                    src={profile.avatar_url}
                    alt={profile.name ?? ''}
                    width={72}
                    height={72}
                    style={{
                      borderRadius: '50%', objectFit: 'cover',
                      border: '2px solid rgba(0,0,0,0.1)', display: 'block',
                      filter: avatarHovered ? 'brightness(0.78)' : 'none',
                      transition: 'filter 0.15s',
                    }}
                  />
                ) : (
                  <div style={{ filter: avatarHovered ? 'brightness(0.78)' : 'none', transition: 'filter 0.15s' }}>
                    <Avatar variant="gradient" name={profile.name} size={72} />
                  </div>
                )}

                {/* Camera badge */}
                <div style={{
                  position: 'absolute', bottom: '1px', right: '1px',
                  width: '22px', height: '22px', borderRadius: '50%',
                  background: 'rgba(0,0,0,0.62)',
                  border: '1.5px solid rgba(0,0,0,0.18)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  pointerEvents: 'none',
                }}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2"
                    strokeLinecap="round" strokeLinejoin="round" width="11" height="11">
                    <path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/>
                    <circle cx="12" cy="13" r="4"/>
                  </svg>
                </div>

                {/* Upload spinner overlay */}
                {avatarUploading && (
                  <div style={{
                    position: 'absolute', inset: 0, borderRadius: '50%',
                    background: 'rgba(0,0,0,0.52)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                  }}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" width="18" height="18"
                      style={{ animation: 'spin 0.8s linear infinite' }}>
                      <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
                    </svg>
                  </div>
                )}
              </button>
            ) : (
              profile.avatar_url ? (
                <Image src={profile.avatar_url} alt={profile.name ?? ''} width={72} height={72} style={{ borderRadius: '50%', objectFit: 'cover', border: '2px solid rgba(0,0,0,0.1)', display: 'block' }} />
              ) : (
                <Avatar variant="gradient" name={profile.name} size={72} />
              )
            )}
            <input ref={avatarInputRef} type="file" accept="image/jpeg,image/png,image/webp"
              onChange={handleAvatarUpload} style={{ display: 'none' }} />
          </div>

          {/* Info */}
          <div style={{ flex: 1, minWidth: 0, paddingTop: '2px' }}>

            {/* Name row — name + follow/edit button inline */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '2px', flexWrap: 'wrap' }}>
              <h1 className="font-display" style={{
                fontSize: '1.35rem', fontWeight: 600, color: '#33261a',
                letterSpacing: '-0.02em', lineHeight: 1.2, margin: 0,
              }}>
                {profile.name ?? handle}
              </h1>

              {isOwnProfile ? (
                <button
                  onClick={() => setEditOpen(true)}
                  className="font-body"
                  style={{
                    background: 'transparent', border: '1px solid rgba(0,0,0,0.12)',
                    borderRadius: '20px', padding: '3px 12px',
                    color: '#6b5d4f', fontSize: '12px', cursor: 'pointer',
                    transition: 'border-color 0.15s, color 0.15s',
                    flexShrink: 0,
                  }}
                >
                  Edit Profile
                </button>
              ) : currentUserId ? (
                <>
                  {!iBlockedThem && !theyBlockedMe && (
                    <button
                      onClick={handleFollow}
                      disabled={followLoading}
                      onMouseEnter={() => setFollowHovered(true)}
                      onMouseLeave={() => setFollowHovered(false)}
                      className="font-body"
                      style={{
                        background: isFollowing
                          ? (followHovered ? 'rgba(224,85,85,0.12)' : 'rgba(0,0,0,0.08)')
                          : isPendingFollow
                            ? 'rgba(0,0,0,0.05)'
                            : 'transparent',
                        border: isFollowing
                          ? `1px solid ${followHovered ? 'rgba(224,85,85,0.5)' : 'rgba(0,0,0,0.15)'}`
                          : '1px solid rgba(0,0,0,0.15)',
                        borderRadius: '20px', padding: '3px 14px',
                        color: isFollowing
                          ? (followHovered ? '#e05555' : '#33261a')
                          : isPendingFollow
                            ? (followHovered ? '#e05555' : '#6b5d4f')
                            : '#33261a',
                        fontSize: '12px', fontWeight: 500,
                        cursor: followLoading ? 'default' : 'pointer',
                        transition: 'all 0.15s',
                        flexShrink: 0, minWidth: '80px', textAlign: 'center',
                      }}
                    >
                      {isFollowing
                        ? (followHovered ? 'Unfollow' : 'Following')
                        : isPendingFollow
                          ? (followHovered ? 'Cancel' : 'Requested')
                          : 'Follow'}
                    </button>
                  )}
                  {/* Three-dot menu */}
                  <div style={{ position: 'relative', flexShrink: 0 }}>
                    <button
                      onClick={() => setBlockMenuOpen(o => !o)}
                      style={{
                        background: 'none', border: 'none', cursor: 'pointer', padding: '2px 4px',
                        color: '#6b5d4f', display: 'flex', alignItems: 'center',
                      }}
                      aria-label="More options"
                    >
                      <svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18">
                        <circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>
                      </svg>
                    </button>
                    {blockMenuOpen && (
                      <>
                        <div style={{ position: 'fixed', inset: 0, zIndex: 99 }} onClick={() => setBlockMenuOpen(false)} />
                        <div style={{
                          position: 'absolute', left: 0, top: 'calc(100% + 4px)', zIndex: 100,
                          background: '#faf8f4', border: '1px solid rgba(0,0,0,0.08)',
                          borderRadius: '10px', boxShadow: '0 8px 24px rgba(58,42,26,0.12)',
                          minWidth: '180px', overflow: 'hidden',
                        }}>
                          {iBlockedThem ? (
                            <button
                              onClick={() => handleUnblock()}
                              className="font-body"
                              style={{
                                display: 'block', width: '100%', textAlign: 'left',
                                padding: '11px 16px', background: 'none', border: 'none',
                                fontSize: '14px', color: '#33261a', cursor: 'pointer',
                              }}
                              onMouseEnter={e => { e.currentTarget.style.background = 'rgba(0,0,0,0.04)' }}
                              onMouseLeave={e => { e.currentTarget.style.background = 'none' }}
                            >
                              Unblock {profile.name ?? `@${profile.handle}`}
                            </button>
                          ) : (
                            <button
                              onClick={() => { setBlockMenuOpen(false); setBlockConfirm(true) }}
                              className="font-body"
                              style={{
                                display: 'block', width: '100%', textAlign: 'left',
                                padding: '11px 16px', background: 'none', border: 'none',
                                fontSize: '14px', color: '#e05555', cursor: 'pointer',
                              }}
                              onMouseEnter={e => { e.currentTarget.style.background = 'rgba(232,93,93,0.06)' }}
                              onMouseLeave={e => { e.currentTarget.style.background = 'none' }}
                            >
                              Block {profile.name ?? `@${profile.handle}`}
                            </button>
                          )}
                          <div style={{ height: '1px', background: 'rgba(0,0,0,0.06)' }} />
                          <button
                            onClick={() => { setBlockMenuOpen(false); setReportOpen(true) }}
                            className="font-body"
                            style={{
                              display: 'block', width: '100%', textAlign: 'left',
                              padding: '11px 16px', background: 'none', border: 'none',
                              fontSize: '14px', color: '#6b5d4f', cursor: 'pointer',
                            }}
                            onMouseEnter={e => { e.currentTarget.style.background = 'rgba(0,0,0,0.04)' }}
                            onMouseLeave={e => { e.currentTarget.style.background = 'none' }}
                          >
                            Report
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </>
              ) : null}
            </div>

            {/* Handle */}
            <p className="font-body" style={{ color: '#6b5d4f', fontSize: '13px', marginBottom: '5px' }}>
              @{profile.handle}
            </p>

            {/* Bio */}
            {profile.bio && (
              <p className="font-body" style={{ color: '#33261a', fontSize: '13px', lineHeight: 1.5, marginBottom: '6px' }}>
                {profile.bio}
              </p>
            )}

            {/* Follower / following counts — clickable */}
            <div style={{ display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' }}>
              <button className="count-btn" onClick={() => setFollowListModal('followers')}>
                {followerCount} {followerCount === 1 ? 'follower' : 'followers'}
              </button>
              <span className="font-body" style={{ color: '#4a4438', fontSize: '13px' }}> · </span>
              <button className="count-btn" onClick={() => setFollowListModal('following')}>
                {followingCount} following
              </button>
            </div>
          </div>
        </div>

        {iBlockedThem ? (
          /* ── You blocked this user ─────────────────────────────────── */
          <div style={{
            display: 'flex', flexDirection: 'column', alignItems: 'center',
            paddingTop: '56px', gap: '10px', textAlign: 'center',
          }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="#6b5d4f" strokeWidth="1.5"
              strokeLinecap="round" strokeLinejoin="round" width="36" height="36">
              <circle cx="12" cy="12" r="10"/>
              <path d="M4.93 4.93l14.14 14.14"/>
            </svg>
            <p className="font-display" style={{ fontSize: '1.15rem', fontWeight: 600, color: '#33261a', marginTop: '6px' }}>
              You&apos;ve blocked this user
            </p>
            <p className="font-body" style={{ color: '#6b5d4f', fontSize: '14px', maxWidth: '260px', lineHeight: '1.55' }}>
              Their content is hidden from your feeds. You can unblock them from Settings.
            </p>
            <button
              onClick={handleUnblock}
              className="font-body"
              style={{
                marginTop: '4px', background: 'transparent',
                border: '1px solid rgba(0,0,0,0.15)', borderRadius: '20px',
                padding: '7px 20px', color: '#6b5d4f', fontSize: '13px', cursor: 'pointer',
                transition: 'color 0.15s, border-color 0.15s',
              }}
              onMouseEnter={e => { e.currentTarget.style.color = '#33261a'; e.currentTarget.style.borderColor = 'rgba(0,0,0,0.25)' }}
              onMouseLeave={e => { e.currentTarget.style.color = '#6b5d4f'; e.currentTarget.style.borderColor = 'rgba(0,0,0,0.15)' }}
            >
              Unblock
            </button>
          </div>
        ) : isPrivateAndGated ? (
          /* ── Private profile locked state ─────────────────────────── */
          <div style={{
            display: 'flex', flexDirection: 'column', alignItems: 'center',
            paddingTop: '56px', gap: '10px', textAlign: 'center',
          }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="#6b5d4f" strokeWidth="1.5"
              strokeLinecap="round" strokeLinejoin="round" width="36" height="36">
              <rect x="3" y="11" width="18" height="11" rx="2" />
              <path d="M7 11V7a5 5 0 0110 0v4" />
            </svg>
            <p className="font-display" style={{ fontSize: '1.15rem', fontWeight: 600, color: '#33261a', marginTop: '6px' }}>
              This profile is private
            </p>
            <p className="font-body" style={{ color: '#6b5d4f', fontSize: '14px', maxWidth: '260px', lineHeight: '1.55' }}>
              {privateGateMessage}
            </p>
          </div>
        ) : (
          <>
            {/* ── Tab bar ─────────────────────────────────────────────── */}
            <div style={{
              display: 'flex',
              borderBottom: '1px solid rgba(0,0,0,0.08)',
              marginBottom: '14px',
            }}>
              {tabs.map(tab => {
                const active = activeTab === tab
                return (
                  <button
                    key={tab}
                    onClick={() => setActiveTab(tab)}
                    className="font-body"
                    style={{
                      background: 'none', border: 'none', cursor: 'pointer',
                      padding: '9px 16px',
                      fontSize: '13px', fontWeight: active ? 600 : 400,
                      color: active ? '#33261a' : '#6b5d4f',
                      borderBottom: active ? '2px solid #33261a' : '2px solid transparent',
                      marginBottom: '-1px',
                      transition: 'color 0.15s',
                    }}
                  >
                    {TAB_LABELS[tab]}
                  </button>
                )
              })}
            </div>

            {/* ── Bookmarked privacy reassurance (own profile only) ───── */}
            {activeTab === 'bookmarked' && isOwnProfile && (
              <div
                style={{
                  display: 'flex', alignItems: 'center', gap: '6px',
                  marginTop: '-8px', marginBottom: '14px',
                  fontFamily: theme.fonts.body,
                  fontSize: '12px',
                  color: theme.colors.textMuted,
                }}
              >
                <svg
                  viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                  width="11" height="11" aria-hidden
                >
                  <rect x="3" y="11" width="18" height="11" rx="2" />
                  <path d="M7 11V7a5 5 0 0110 0v4" />
                </svg>
                <span>Only you can see these.</span>
              </div>
            )}

            {/* ── Category filter ──────────────────────────────────────── */}
            {activeTab !== 'collections' && (
              <div style={{ marginBottom: '16px' }}>
                <div style={{ display: 'flex', gap: '6px', overflowX: 'auto', scrollbarWidth: 'none', paddingBottom: '2px' }}>
                  {CATEGORIES.map(cat => {
                    const active = categoryFilter === cat
                    const color = cat === 'all' ? '#6b5d4f' : CATEGORY_COLORS[cat]
                    return (
                      <button
                        key={cat}
                        onClick={() => setCategoryFilter(cat)}
                        className="font-body"
                        style={{
                          background: active ? (cat === 'all' ? 'rgba(0,0,0,0.1)' : color) : 'transparent',
                          border: `1px solid ${active ? (cat === 'all' ? 'rgba(0,0,0,0.15)' : color) : 'rgba(0,0,0,0.1)'}`,
                          borderRadius: '20px', padding: '4px 11px',
                          fontSize: '12px', fontWeight: active ? 600 : 400,
                          color: active ? (cat === 'all' ? '#33261a' : '#ffffff') : '#6b5d4f',
                          cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
                          transition: 'all 0.13s',
                        }}
                      >
                        {cat === 'all' ? 'All' : CATEGORY_LABELS[cat]}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* ── Grid ────────────────────────────────────────────────── */}
            {activeTab === 'collections' ? (
              <>
                {/* ── Category filter pills ────────────────────────────── */}
                {(collections.length > 0 || collectionsLoading) && (
                  <div style={{ marginBottom: '12px' }}>
                    <div style={{ display: 'flex', gap: '6px', overflowX: 'auto', scrollbarWidth: 'none', paddingBottom: '2px' }}>
                      {(['all', ...COLLECTION_CATEGORIES] as (CollectionCategory | 'all')[]).map(cat => {
                        const active = collectionsFilter === cat
                        const color = cat === 'all' ? '#6b5d4f' : CATEGORY_COLORS[cat]
                        return (
                          <button
                            key={cat}
                            onClick={() => setCollectionsFilter(cat)}
                            className="font-body"
                            style={{
                              background: active ? (cat === 'all' ? 'rgba(0,0,0,0.1)' : color) : 'transparent',
                              border: `1px solid ${active ? (cat === 'all' ? 'rgba(0,0,0,0.15)' : color) : 'rgba(0,0,0,0.1)'}`,
                              borderRadius: '20px', padding: '4px 11px',
                              fontSize: '12px', fontWeight: active ? 600 : 400,
                              color: active ? (cat === 'all' ? '#33261a' : '#ffffff') : '#6b5d4f',
                              cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0,
                              transition: 'all 0.13s',
                            }}
                          >
                            {cat === 'all' ? 'All' : CATEGORY_LABELS[cat]}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {isOwnProfile && (
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '14px' }}>
                    <button
                      onClick={() => setNewCollectionOpen(true)}
                      className="font-body"
                      style={{
                        background: 'transparent',
                        border: '1px solid rgba(0,0,0,0.15)',
                        borderRadius: '20px', padding: '5px 14px',
                        color: '#33261a', fontSize: '12px', fontWeight: 500,
                        cursor: 'pointer', transition: 'border-color 0.15s',
                      }}
                    >
                      + New Collection
                    </button>
                  </div>
                )}

                {/* ── Saved from others ─────────────────────────────────── */}
                {isOwnProfile && savedCollections.length > 0 && (
                  <div style={{ marginBottom: '28px' }}>
                    <p className="font-body" style={{ fontSize: '11px', color: '#a09278', letterSpacing: '0.05em', textTransform: 'uppercase', marginBottom: '10px' }}>
                      Saved from others
                    </p>
                    <div style={{ display: 'flex', gap: '10px', overflowX: 'auto', scrollbarWidth: 'none', paddingBottom: '4px' }}>
                      {savedCollections.map(col => {
                        const color = CATEGORY_COLORS[col.category] ?? '#6b5d4f'
                        return (
                          <Link
                            key={col.id}
                            href={`/collections/${col.id}`}
                            style={{ textDecoration: 'none', flexShrink: 0 }}
                          >
                            <div style={{
                              width: '140px',
                              background: `${color}10`,
                              border: `1px solid ${color}28`,
                              borderRadius: '12px',
                              padding: '10px 11px',
                              transition: 'box-shadow 0.15s',
                            }}
                              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.boxShadow = '0 2px 12px rgba(58,42,26,0.12)' }}
                              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.boxShadow = 'none' }}
                            >
                              {/* Category dot + label */}
                              <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginBottom: '7px' }}>
                                <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: color, flexShrink: 0 }} />
                                <span className="font-body" style={{ fontSize: '10px', color, fontWeight: 600, letterSpacing: '0.04em' }}>
                                  {CATEGORY_LABELS[col.category]}
                                </span>
                              </div>
                              {/* Collection name */}
                              <p className="font-display" style={{
                                fontSize: '13px', fontWeight: 600, color: '#33261a',
                                lineHeight: 1.3, marginBottom: '6px',
                                overflow: 'hidden', display: '-webkit-box',
                                WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
                              }}>
                                {col.name}
                              </p>
                              {/* Owner + count */}
                              <p className="font-body" style={{ fontSize: '11px', color: '#a09278', lineHeight: 1.3 }}>
                                {col.owner_name ?? (col.owner_handle ? `@${col.owner_handle}` : 'Unknown')}
                              </p>
                              <p className="font-body" style={{ fontSize: '11px', color: '#a09278' }}>
                                {col.item_count} {col.item_count === 1 ? 'item' : 'items'}
                              </p>
                            </div>
                          </Link>
                        )
                      })}
                    </div>
                  </div>
                )}
                {collectionsLoading ? (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}>
                    {[1, 2, 3, 4, 5, 6].map(i => (
                      <div key={i} className="skeleton-pulse" style={{ aspectRatio: '3/4', borderRadius: '10px', background: '#efe9e0' }} />
                    ))}
                  </div>
                ) : collectionsError ? (
                  <div style={{ textAlign: 'center', paddingTop: '48px' }}>
                    <p className="font-display" style={{ fontSize: '1.05rem', fontWeight: 600, color: '#33261a', marginBottom: '6px' }}>
                      Something went wrong
                    </p>
                    <p className="font-body" style={{ color: '#6b5d4f', fontSize: '14px', marginBottom: '18px' }}>
                      Couldn&rsquo;t load these collections.
                    </p>
                    <button
                      onClick={() => loadCollections(profile.id)}
                      className="font-body"
                      style={{
                        background: '#33261a', color: '#faf8f4', border: 'none',
                        borderRadius: '20px', padding: '8px 20px',
                        fontSize: '13px', fontWeight: 600, cursor: 'pointer',
                      }}
                    >
                      Try again
                    </button>
                  </div>
                ) : (() => {
                  const filteredCollections = collectionsFilter === 'all'
                    ? collections
                    : collections.filter(c => c.category === collectionsFilter)
                  const visibleCats = COLLECTION_CATEGORIES.filter(cat =>
                    filteredCollections.some(c => c.category === cat)
                  )
                  return filteredCollections.length === 0 ? (
                    collections.length === 0 ? (
                      isOwnProfile ? (
                        <EmptyState
                          title="No collections yet"
                          description="Group your recommendations and bookmarks into collections. Tap + New Collection to get started."
                        />
                      ) : (
                        <EmptyState
                          title="No collections yet"
                          description={`${profile?.name ?? 'This person'} hasn't created any collections yet.`}
                        />
                      )
                    ) : (
                      <EmptyState
                        title={`No ${CATEGORY_LABELS[collectionsFilter as CollectionCategory]} collections`}
                        description="Try a different category, or create a new collection."
                      />
                    )
                  ) : (
                    <>
                      <style>{`
                        @media (max-width: 480px) { .collections-grid { grid-template-columns: repeat(2, 1fr) !important; } }
                        @media (max-width: 320px) { .collections-grid { grid-template-columns: repeat(1, 1fr) !important; } }
                      `}</style>
                      {visibleCats.map(cat => {
                        const catCollections = filteredCollections.filter(c => c.category === cat)
                        const color = CATEGORY_COLORS[cat]
                        return (
                          <div key={cat} style={{ marginBottom: '24px' }}>
                            {collectionsFilter === 'all' && (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
                                <div style={{ width: '8px', height: '8px', borderRadius: '50%', background: color, flexShrink: 0 }} />
                                <h3 className="font-display" style={{ fontSize: '0.9rem', fontWeight: 600, color: '#33261a', letterSpacing: '-0.01em' }}>
                                  {CATEGORY_LABELS[cat]}
                                </h3>
                                <span className="font-body" style={{ fontSize: '12px', color: '#a09278' }}>
                                  {catCollections.length}
                                </span>
                              </div>
                            )}
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}
                              className="collections-grid">
                              {catCollections.map(col => (
                                <CollectionCard key={col.id} collection={col} />
                              ))}
                            </div>
                          </div>
                        )
                      })}
                    </>
                  )
                })()}
              </>
            ) : recsLoading ? (
              <ProfileGridSkeleton />
            ) : recsError ? (
              <div style={{ textAlign: 'center', paddingTop: '48px' }}>
                <p className="font-display" style={{ fontSize: '1.05rem', fontWeight: 600, color: '#33261a', marginBottom: '6px' }}>
                  Something went wrong
                </p>
                <p className="font-body" style={{ color: '#6b5d4f', fontSize: '14px', marginBottom: '18px' }}>
                  Couldn&rsquo;t load these recommendations.
                </p>
                <button
                  onClick={() => loadRecs(activeTab, profile.id)}
                  className="font-body"
                  style={{
                    background: '#33261a', color: '#faf8f4', border: 'none',
                    borderRadius: '20px', padding: '8px 20px',
                    fontSize: '13px', fontWeight: 600, cursor: 'pointer',
                  }}
                >
                  Try again
                </button>
              </div>
            ) : filteredRecs.length === 0 ? (
              activeTab === 'posted' ? (
                isOwnProfile ? (
                  <EmptyState
                    title="Nothing shared yet"
                    description="You haven't shared any recommendations yet. What's something you've loved lately?"
                  />
                ) : (
                  <EmptyState
                    title="Nothing shared yet"
                    description={`${profile?.name ?? 'This person'} hasn't recommended anything yet.`}
                  />
                )
              ) : activeTab === 'bookmarked' ? (
                <EmptyState
                  title="No bookmarks yet"
                  description="Save recommendations you want to revisit. Only you can see what you bookmark."
                />
              ) : isOwnProfile ? (
                <EmptyState
                  title="No likes yet"
                  description="When you ❤️ a recommendation, it'll show up here."
                />
              ) : (
                <EmptyState
                  title="No likes yet"
                  description={`${profile?.name ?? 'This person'} hasn't liked anything yet.`}
                />
              )
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}
                className="profile-grid">
                <style>{`@media (max-width: 480px) { .profile-grid { grid-template-columns: repeat(2, 1fr) !important; } }`}</style>
                {filteredRecs.map((rec, i) => (
                  <div
                    key={rec.id}
                    className="grid-tile-anim"
                    style={{ animationDelay: `${Math.min(i * 40, 200)}ms` }}
                  >
                    <GridTile
                      rec={rec}
                      onClick={() => openRecModal(rec)}
                      onMenu={isOwnProfile && (activeTab === 'posted' || activeTab === 'bookmarked')
                        ? (rect) => openRecMenu(rec, rect)
                        : undefined}
                    />
                  </div>
                ))}
              </div>
            )}

            {/* Sentinel: IntersectionObserver fires loadMoreRecs when this enters viewport */}
            {activeTab !== 'collections' && !recsLoading && !recsError && (
              <>
                <div ref={recsSentinelRef} style={{ height: 1 }} />
                {recsLoadingMore && (
                  <div style={{ display: 'flex', justifyContent: 'center', padding: '24px 0' }}>
                    <div
                      className="feed-spinner"
                      style={{
                        width: 20, height: 20,
                        border: `2px solid ${theme.colors.input}`,
                        borderTopColor: '#6b5d4f',
                        borderRadius: '50%',
                      }}
                    />
                  </div>
                )}
                {!recsLoadingMore && !recsHasMore && filteredRecs.length > 0 && (
                  <div style={{
                    textAlign: 'center', padding: '40px 24px 8px',
                    color: theme.colors.textMuted,
                    fontFamily: theme.fonts.body,
                    fontSize: '13px', fontStyle: 'italic', letterSpacing: '0.01em',
                  }}>
                    That&rsquo;s everything for now. Time to go enjoy the recommendations.
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/* ── Followers / Following modal ───────────────────────────── */}
      {followListModal && profile && (
        <FollowListModal
          type={followListModal}
          profileId={profile.id}
          currentUserId={currentUserId}
          onClose={() => setFollowListModal(null)}
        />
      )}

      {/* ── Edit profile modal ─────────────────────────────────────── */}
      {editOpen && profile && (
        <EditProfileModal
          profile={profile}
          currentUserId={currentUserId}
          onClose={() => setEditOpen(false)}
          onSave={({ name, bio, avatar_url }) => {
            setProfile(prev => prev ? { ...prev, name, bio, avatar_url } : prev)
            window.dispatchEvent(new CustomEvent('notable:avatar-updated', { detail: { url: avatar_url } }))
            setEditOpen(false)
          }}
        />
      )}

      {/* ── Recommendation modal ───────────────────────────────────── */}
      {selectedRec && (
        <RecModal
          rec={selectedRec}
          accentColor={accentColor}
          liked={modalLiked}
          bookmarked={modalBookmarked}
          likeCount={modalLikeCount}
          commentCount={modalCommentCount}
          comments={modalComments}
          loadingComments={modalLoadingComments}
          commentInput={modalCommentInput}
          submittingComment={modalSubmittingComment}
          currentUserProfile={currentUserProfile}
          currentUserId={currentUserId}
          commentInputRef={commentInputRef}
          focusInput={false}
          onLike={handleModalLike}
          onBookmark={handleModalBookmark}
          onClose={() => setSelectedRec(null)}
          onCommentChange={setModalCommentInput}
          onCommentSubmit={handleModalComment}
          context="profile"
          onRecDeleted={() => {
            setRecs(prev => prev.filter(r => r.id !== selectedRec.id))
            setSelectedRec(null)
          }}
        />
      )}

      {/* ── Block confirmation modal ────────────────────────────────── */}
      {blockConfirm && profile && (
        <div
          onClick={() => setBlockConfirm(false)}
          style={{
            position: 'fixed', inset: 0, zIndex: 400,
            background: 'rgba(0,0,0,0.65)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: '16px',
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              width: '100%', maxWidth: '400px',
              background: '#faf8f4', borderRadius: '16px',
              border: '1px solid rgba(0,0,0,0.08)',
              padding: '28px 24px',
              boxShadow: '0 32px 80px rgba(58,42,26,0.5)',
            }}
          >
            <h3 className="font-display" style={{ fontSize: '1.05rem', fontWeight: 600, color: '#33261a', marginBottom: '12px' }}>
              Block {profile.name ?? `@${profile.handle}`}?
            </h3>
            <p className="font-body" style={{ fontSize: '14px', color: '#6b5d4f', lineHeight: '1.55', marginBottom: '24px' }}>
              Their recommendations won&apos;t appear in your feeds, and yours won&apos;t appear in theirs. You can undo this from Settings → Blocked Users.
            </p>
            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
              <button
                onClick={() => setBlockConfirm(false)}
                className="font-body"
                style={{
                  background: 'rgba(0,0,0,0.08)', border: 'none', borderRadius: '8px',
                  color: '#6b5d4f', fontSize: '14px', padding: '9px 18px', cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleBlock}
                disabled={blockLoading}
                className="font-body"
                style={{
                  background: '#e05555', border: 'none', borderRadius: '8px',
                  color: '#fff', fontSize: '14px', fontWeight: 600,
                  padding: '9px 18px', cursor: blockLoading ? 'default' : 'pointer',
                  opacity: blockLoading ? 0.7 : 1, transition: 'opacity 0.15s',
                }}
              >
                {blockLoading ? 'Blocking…' : 'Block'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── New collection modal ───────────────────────────────────────── */}
      {newCollectionOpen && currentUserId && (
        <NewCollectionModal
          currentUserId={currentUserId}
          onClose={() => setNewCollectionOpen(false)}
          onCreate={col => {
            setCollections(prev => [col, ...prev])
            setUserCollections(prev => [col, ...prev])
            setNewCollectionOpen(false)
            router.push(`/collections/${col.id}`)
          }}
        />
      )}

      {/* ── New collection modal (from add-to-collection menu) ─────────────── */}
      {menuNewCollectionOpen && currentUserId && menuRec && (
        <NewCollectionModal
          currentUserId={currentUserId}
          prefilledCategory={menuRec.category as CollectionCategory}
          onClose={() => setMenuNewCollectionOpen(false)}
          onCreate={async col => {
            const rec = menuRec
            // Optimistically add to state and mark membership
            setUserCollections(prev => [col, ...prev])
            setCollectionMembership(prev => {
              const n = new Map(prev)
              const s = new Set(n.get(rec.id) ?? [])
              s.add(col.id)
              n.set(rec.id, s)
              return n
            })
            // Write to DB: add item + set as cover
            const itemOk = await checkedWrite(
              supabase.current.from('collection_items').insert({ collection_id: col.id, recommendation_id: rec.id })
            )
            if (!itemOk) {
              setCollectionMembership(prev => {
                const n = new Map(prev)
                const s = new Set(n.get(rec.id) ?? [])
                s.delete(col.id)
                n.set(rec.id, s)
                return n
              })
              toast('Created the collection, but couldn’t add this item. Please try again.')
              setMenuNewCollectionOpen(false)
              return
            }
            const coverOk = await checkedWrite(
              supabase.current.from('collections').update({
                cover_recommendation_id: rec.id, updated_at: new Date().toISOString(),
              }).eq('id', col.id)
            )
            // Reflect cover and count in local state
            setUserCollections(prev => prev.map(c =>
              c.id === col.id
                ? {
                    ...c,
                    ...(coverOk ? { cover_recommendation_id: rec.id } : {}),
                    collection_items: [{ recommendation_id: rec.id, recommendations: { image_url: rec.image_url ?? null } }],
                  }
                : c
            ))
            setMenuNewCollectionOpen(false)
          }}
        />
      )}

      {/* ── Add-to-collection menu ────────────────────────────────────────── */}
      {menuRec && menuPosition && (
        <AddToCollectionMenu
          rec={menuRec}
          userCollections={userCollections}
          membership={collectionMembership.get(menuRec.id) ?? new Set()}
          position={menuPosition}
          onToggle={colId => handleToggleCollection(menuRec.id, colId)}
          onNewCollection={() => {
            setMenuNewCollectionOpen(true)
            setMenuRec(menuRec)
            setMenuPosition(null)
          }}
          onClose={() => { setMenuRec(null); setMenuPosition(null) }}
        />
      )}

      {/* ── Report user modal ─────────────────────────────────────────── */}
      {reportOpen && profile && currentUserId && (
        <ReportModal
          title={`Report ${profile.name ?? `@${profile.handle}`}`}
          onSubmit={async (reason, details) => {
            const fullReason = details ? `${reason} — ${details}` : reason
            const { error } = await supabase.current.from('user_reports').insert({
              reporter_id: currentUserId,
              reported_user_id: profile.id,
              reason: fullReason,
            })
            return !error
          }}
          onClose={() => setReportOpen(false)}
          zIndex={450}
        />
      )}

    </>
  )
}
