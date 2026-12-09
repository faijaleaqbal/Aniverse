package me.vyapora.aniflick;

import org.junit.Test;
import static org.junit.Assert.*;

public class PlayersTest {
    @Test public void liveTitleWithoutMalUsesTvplus() {
        Title title = new Title();
        title.anilistId = 177709;
        assertEquals(Players.TVPLUS, Players.defaultPlayer(title));
        assertNull(Players.zokoUrl(title, 1, "sub"));
        assertTrue(Players.tvplusUrl(title, 2).contains("/anilist/177709/2?"));
    }

    @Test public void titleWithMalUsesZoko() {
        Title title = new Title();
        title.malId = 58939;
        assertEquals(Players.ZOKO, Players.defaultPlayer(title));
        assertTrue(Players.zokoUrl(title, 3, "dub").contains("/mal/58939/3/dub?"));
    }
}
