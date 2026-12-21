import { useEffect, useRef, useState } from 'react';

import { useEnv } from '@/context/EnvContext';
import { Book } from '@/types/book';
import { getUserLang } from '@/utils/misc';
import { isWebAppPlatform } from '@/services/environment';
import { demoLibraries as libraries } from '@/services/demoBooks';

interface DemoBooks {
  library: string[];
}

export const useDemoBooks = () => {
  const { envConfig } = useEnv();
  const [books, setBooks] = useState<Book[]>([]);
  const isLoading = useRef(false);

  useEffect(() => {
    if (isLoading.current) return;
    const demoBooksFetchedFlag = localStorage.getItem('demoBooksFetched');
    if (!isWebAppPlatform() || demoBooksFetchedFlag) return;
    isLoading.current = true;
    let cancelled = false;

    const userLang = getUserLang() as keyof typeof libraries;
    const fetchDemoBooks = async () => {
      try {
        const appService = await envConfig.getAppService();
        if (cancelled) return;
        const demoBooks = libraries[userLang] || (libraries.en as DemoBooks);
        const imported = await Promise.all(
          demoBooks.library.map((url) =>
            appService.importBook(url, [], { saveBook: false }).catch(() => null),
          ),
        );
        if (cancelled) return;
        const loaded = imported.filter((book): book is Book => book !== null);
        if (loaded.length > 0) {
          localStorage.setItem('demoBooksFetched', 'true');
          setBooks(loaded);
        }
      } catch (error) {
        console.error('Failed to import demo books:', error);
      } finally {
        if (cancelled) {
          isLoading.current = false;
        }
      }
    };

    void fetchDemoBooks();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return books;
};
