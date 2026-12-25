#include <unity.h>


extern void tests_3p();
extern void tests_4p();
extern void tests_multi_osc();


void setUp(void) {
    // set stuff up here
}

void tearDown(void) {
    // clean stuff up here
}


int main(int argc, char **argv) {
    UNITY_BEGIN();
    tests_3p();
    tests_4p();
    tests_multi_osc();
    return UNITY_END();
}
