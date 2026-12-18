import Navbar from '@/components/Navbar';
import Hero from '@/components/Hero';
import About from '@/components/About';
import Skills from '@/components/Skills';
import Experience from '@/components/Experience';
import Portfolio from '@/components/Portfolio';
import Projects from '@/components/Projects';
import Contact from '@/components/Contact';
import Footer from '@/components/Footer';
import ScrollToTop from '@/components/ScrollToTop';
import { getPortfolioData } from '@/lib/data';

export default async function Home() {
  const data = await getPortfolioData();

  return (
    <div className="relative min-h-screen flex flex-col">
      {/* Navbar */}
      <Navbar resumeUrl={data.content.resume_url} resumeFilename={data.content.resume_filename} />

      {/* Main sections in the requested presentation order */}
      <main className="flex-grow">
        {/* 1. Home (Hero) */}
        <Hero
          socialLinks={data.socialLinks}
          typedText={data.content.hero_typed_text ?? ''}
          name={data.content.hero_name ?? ''}
          greeting={data.content.hero_greeting ?? ''}
          photo={data.content.hero_photo ?? ''}
        />

        {/* 2. About (includes Education) */}
        <About content={data.content} education={data.education} />

        {/* 3. Experience */}
        <Experience experiences={data.experiences} content={data.content} />

        {/* 4. Portfolio */}
        <Portfolio certificates={data.certificates} activities={data.activities} content={data.content} />

        {/* 5. Projects */}
        <Projects projects={data.projects} content={data.content} />

        {/* 6. Skills */}
        <Skills categories={data.skillCategories} content={data.content} />

        {/* 7. Contact */}
        <Contact socialLinks={data.socialLinks} email={data.content.contact_email ?? ''} content={data.content} />
      </main>

      {/* Footer */}
      <Footer />

      {/* Scroll to top */}
      <ScrollToTop />
    </div>
  );
}
