<template>
  <Popover class="relative inline-block">
    <PopoverButton
      :aria-label="$t('casUploads.notificationMenu')"
      class="rounded-md focus-visible:outline focus-visible:outline-blue-500"
    >
      <UserHeaderWidget
        :notifications="
          unread.length + notificationCount + deletionNotificationCount
        "
        ><BellIcon class="h-5"
      /></UserHeaderWidget>
    </PopoverButton>
    <transition
      enter-active-class="transition ease-out duration-100"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition ease-in duration-75"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <PopoverPanel
        class="fixed inset-x-4 top-16 z-50 focus:outline-none shadow-md lg:absolute lg:inset-x-auto lg:right-0 lg:top-10 lg:w-96"
      >
        <UserHeaderNotificationWidgetPanel :notifications="unread" />
      </PopoverPanel>
    </transition>
  </Popover>
</template>
<script setup lang="ts">
import { Popover, PopoverButton, PopoverPanel } from "@headlessui/vue";
import { BellIcon } from "@heroicons/vue/16/solid";
const notifications = useNotifications();
const unread = computed(() =>
  notifications.value.filter((notification) => !notification.read),
);
const { notificationCount } = useCasUploads();
const { notificationCount: deletionNotificationCount, syncActiveDeletions } =
  useCasDeletions();
onMounted(() => {
  void syncActiveDeletions();
});
</script>
